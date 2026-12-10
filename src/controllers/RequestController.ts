import type {Request, Response} from 'express';
import prisma from "../config/prismaClient.ts";
import {createMessage} from "../services/message.ts";
import type { Message } from "../services/message.ts";
import { decrypt } from "../services/message.ts";
import redis from "../services/redis.ts";
import notifications from "../routes/notifications.ts";
import {sendNotification} from "../socket-server/notifications.ts";
import {hasBlockBetween, getBlockedUserIds} from "../services/block.ts";

export interface Notification  {
    senderId?: string,
    receiverId: string,
    name?: string,
    profilePicture?: string,
    content: string,
    notificationType: "CONNECTION_REQUEST" | "REQUEST_ACCEPTED",
    createdAt: Date,
}

//Message secret
const key = process.env.MESSAGE_ENCRYPT_SECRET

// Method which handles the creation of requests for connecting between users
export const sendConnectionRequest = async (req: Request, res: Response) => {
    try {

        // Getting the senderId, receiverId, and messageContent from the request
        const senderId = (req as any).user?.id;
        const { receiverId, messageContent } = req.body;

        console.log(senderId);
        console.log(messageContent);
        console.log(receiverId);

        // Ensure the ID of both came in the request
        if (!senderId || !receiverId) {
            return res.status(400).json({
                message: "Sender and Receiver IDs are required"
            });
        }

        // Ensure the user isn't somehow requesting themselves
        if (senderId === receiverId) {
            return res.status(400).json({
                message: "You cannot request yourself"
            });
        }

        // Prevent connection requests if a block exists in either direction
        const isBlocked = await hasBlockBetween(senderId, receiverId);
        if (isBlocked) {
            return res.status(404).json({
                message: "User not found"
            });
        }

        // Look for an existing connection request between them
        const existingConnection = await prisma.connectionRequest.findUnique({
            where: {
                senderId_receiverId: { senderId, receiverId }
            }
        });

        // If there is then they can;t create another
        if (existingConnection) {
            return res.status(409).json({
                message: "Request already exists between these users"
            });
        }

        // Get the request sender's profile
        const senderProfile = await prisma.profile.findUnique({
            where: {
                userId: senderId
            }
        })

        // Getting the request receiver's profile
        const receiverProfile = await prisma.profile.findUnique({
            where: {
                userId: receiverId
            }
        })

        // The multiple-table queries for creating the records
        const result = await prisma.$transaction(async (tx) => {

            // Create the Thread between the two users initially
            const thread = await tx.thread.create({
                data: {
                    isAccepted: false,
                    lastMessagePreview: messageContent || "New connection request",
                    lastMessageAt: new Date(),
                    ThreadParticipant: {
                        create: [
                            { profileId: senderId },
                            { profileId: receiverId }
                        ]
                    }
                }
            });

            // Create the connection request object
            const connectionRequest = await tx.connectionRequest.create({
                data: {
                    senderId,
                    receiverId,
                    message: messageContent || `New connection request from ${senderProfile!.name}`,
                    threadId: thread.id,
                    status: 'PENDING'
                }
            });

            // Create the notification object
            const notification = await tx.notification.create({
                data: {
                    recipientId: receiverProfile!.userId,
                    senderId: senderProfile!.userId,
                    type: 'CONNECTION_REQUEST',
                    content: `${senderProfile!.name} sent you a connection request`,
                    entityId: connectionRequest.id
                }
            });

            // Creating the initial message, if it exists
            if (messageContent) {
                const firstMessage: Message = {
                    threadId: thread.id,
                    senderId: senderId,
                    content: messageContent
                }
                await createMessage(firstMessage, tx);
            }

            return { connectionRequest, thread, notification };
        })


        // Send a real-time notification to the receiver
        if (result.notification){
            const notification = result.notification
            if (!receiverProfile) return

            // Create the notification object
            const notificationToSend: Notification = {
                senderId: senderId,
                receiverId: receiverProfile.userId,
                name: receiverProfile.name,
                profilePicture: receiverProfile.profilePicture || "",
                content: notification.content,
                createdAt: notification.createdAt,
                notificationType: notification.type
            }

            // Send the notification to the user through the socket
            await sendNotification(notificationToSend)
        }


        // Invalidate the recipients request cache after they receive a new connection request
        await redis.del(`user:${receiverId}:requests`);
        await redis.del(`recommendation:${senderId}`);
        await redis.del(`recommendation:${receiverId}`);

        return res.status(201).json({
            message: "Request sent successfully",
            data: result
        });

    } catch (error) {
        console.error("Request Error:", error);
        return res.status(500).json({
            message: "Failed to send request", error
        });
    }
};

// Method which handles accepting connect requests between users
export const acceptConnectionRequest = async (req: Request, res: Response) => {
    try {

        // Getting the ID of the user that the request was accepted by, and the requestID itself
        const userId = (req as any).user?.id;
        const { requestId } = req.params;

        // Making sure the request exists
        const connectionRequest = await prisma.connectionRequest.findUnique({
            where : {
                id: requestId!
            }
        });

        // If there is no connection request record indicate to the user of this
        if (!connectionRequest) {
            return res.status(404).json({
                message: "Request not found"
            });
        }

        // Ensuring the logged in user is the intended recipient of this request
        if (connectionRequest.receiverId !== userId) {
            return res.status(403).json({
                message: "You are not authorized to accept this request"
            });
        }

        // Prevent accepting a request if a block exists in either direction
        if (userId) {
            const isBlocked = await hasBlockBetween(userId, connectionRequest.senderId);
            if (isBlocked) {
                return res.status(404).json({
                    message: "Request not found"
                });
            }
        }

        // PENDING is the only status that a live request can have
        if (connectionRequest.status !== 'PENDING') {
            return res.status(400).json({
                message: "This request has already been processed"
            });
        }

        // Get the request sender's profile
        const senderProfile = await prisma.profile.findUnique({
            where: {
                userId: connectionRequest!.senderId
            }
        })

        // Get the request acceptee profile
        const receiverProfile = await prisma.profile.findUnique({
            where: {
                userId: userId
            }
        })

        // Check for a missing profile
        if (!senderProfile || !receiverProfile) {
            return res.status(404).json({
                message: "Profile data missing"
            });
        }

       // Modify the Thread and ConnectionRequest records to reflect the acceptance
        const [connection, thread, notification] = await prisma.$transaction([
            prisma.connectionRequest.update({
                where: {
                    id: requestId!
                },
                data: {
                    status: 'ACCEPTED'
                }
            }),

            // Change the Thread status to accepted, which will allow messages to begin
            prisma.thread.update({
                where: {
                    id: connectionRequest.threadId!
                },
                data: {
                    isAccepted: true
                }
            }),

            // Create the notification object
            prisma.notification.create({
                data: {
                    recipientId: senderProfile.userId,
                    senderId: receiverProfile.userId,
                    type: 'REQUEST_ACCEPTED',
                    content: `${receiverProfile.name} accepted your connection request`,
                    entityId: connectionRequest.threadId
                }
            })
        ]);

        // Send a real-time notification to the receiver
        if (notification){
            if (!receiverProfile) return

            // Create the notification object
            const notificationToSend: Notification = {
                senderId: receiverProfile.userId,
                receiverId: senderProfile.userId,
                name: receiverProfile.name,
                profilePicture: receiverProfile.profilePicture || "",
                content: notification.content,
                createdAt: notification.createdAt,
                notificationType: notification.type
            }

            // Send the notification to the user through the socket
            await sendNotification(notificationToSend)
        }

        // Invalidate the recipients requests cache after they accept a connection request
        await redis.del(`user:${userId}:requests`);
        await redis.del(`recommendation:${userId}`);
        await redis.del(`recommendation:${connectionRequest!.senderId}`);

        return res.status(200).json({
            message: "Request accepted"
        });

    } catch (error) {
        console.error("Accept Error:", error);
        return res.status(500).json({
            message: "Failed to accept request"
        });
    }
};

// Method that handles the declining of connect requests between users, from the Recipient
export const rejectConnectionRequest = async (req: Request, res: Response) => {
    try {

        // Getting the ID of the user that the request was rejected by, and the requestID itself
        const userId = (req as any).user?.id;
        const { requestId } = req.params;

        // Making sure the request exists
        const connectionRequest = await prisma.connectionRequest.findUnique({
            where: {
                id: requestId!
            },
        });

        // If there is no connection request record indicate to the user of this
        if (!connectionRequest) {
            return res.status(404).json({
                message: "Request not found"
            });
        }

        // Ensuring the logged-in user is the intended recipient of this request
        if (connectionRequest.receiverId !== userId) {
            return res.status(403).json({
                message: "You are not authorized to decline this request"
            });
        }

        // Prevent rejecting/modifying a request if a block exists in either direction
        if (userId) {
            const isBlocked = await hasBlockBetween(userId, connectionRequest.senderId);
            if (isBlocked) {
                return res.status(404).json({
                    message: "Request not found"
                });
            }
        }

        // Deleting the Thread and ConnectionRequest records to reflect the rejection
        await prisma.$transaction([
            prisma.connectionRequest.delete({
                where: {
                    id: requestId!
                }
            }),

            prisma.thread.delete({
                where: {
                    id: connectionRequest.threadId!
                }
            }),
        ]);

        // Invalidate the sender & recipents request cache after they reject a connection request
        await redis.del(`user:${userId}:requests`);
        await redis.del(`user:${connectionRequest.senderId}:sent-requests`);

        await redis.del(`recommendation:${userId}`);
        await redis.del(`recommendation:${connectionRequest.senderId}`);

        return res.status(200).json({
            message: "Request declined"
        });

    } catch (error) {
        console.error("Reject Error:", error);
        return res.status(500).json({
            message: "Failed to reject request"
        });
    }
};

// Tweaked Copy of the rejectConnectionRequest method above
// Method that handles the cancellation of connect requests between users, from the Sender
export const cancelConnectionRequest = async (req: Request, res: Response) => {
    try {

        // Getting the ID of the user that the request was cancelled by, and the requestID itself
        const userId = (req as any).user?.id;
        const { requestId } = req.params;

        // Making sure the request exists
        const connectionRequest = await prisma.connectionRequest.findUnique({
            where: {
                id: requestId!
            },
        });

        // If there is no connection request record indicate to the user of this
        if (!connectionRequest) {
            return res.status(404).json({
                message: "Request not found"
            });
        }

        // Ensuring the logged-in user is the sender of this request
        if (connectionRequest.senderId !== userId) {
            return res.status(403).json({
                message: "You are not authorized to cancel this request"
            });
        }

        // Deleting the Thread and ConnectionRequest records to reflect the cancellation
        await prisma.$transaction([
            prisma.connectionRequest.delete({
                where: {
                    id: requestId!
                }
            }),

            prisma.thread.delete({
                where: {
                    id: connectionRequest.threadId!
                }
            }),
        ]);

        // Invalidate the sender & recipents request cache after they cancel a connection request
        await redis.del(`user:${userId}:sent-requests`);
        await redis.del(`user:${connectionRequest.receiverId}:requests`);

        await redis.del(`recommendation:${userId}`);
        await redis.del(`recommendation:${connectionRequest.receiverId}`);

        return res.status(200).json({
            message: "Request cancelled"
        });

    } catch (error) {
        console.error("Cancellation Error:", error);
        return res.status(500).json({
            message: "Failed to cancel request"
        });
    }
};

// Method that gets the pending requests for the logged-in user, including the thread and intro message
export const getConnectionRequests = async (req: Request, res: Response) => {

    try {

        //Get the user's id and their cache key
        const userId = (req as any).user?.id;
        const cacheKey = `user:${userId}:requests`;
        const blockedUserIds = userId ? await getBlockedUserIds(userId) : [];
        const blockedSet = new Set(blockedUserIds);

        // Get the data in redis with their cache key
        const cachedData = await redis.get(cacheKey);

        // If the cache contains the requests, filter blocked senders and early return
        if (cachedData) {
            const cachedRequests = JSON.parse(cachedData);
            const visibleRequests = cachedRequests.filter(
                (r: { senderId?: string; sender?: { id?: string; userId?: string } }) => {
                    const sender = r.senderId ?? r.sender?.userId ?? r.sender?.id;
                    return sender ? !blockedSet.has(sender) : true;
                }
            );
            return res.status(200).json({
                message: "Requests fetched successfully",
                requests: visibleRequests
            });
        }

        // Get all the connection requests that are pending to the logged-in user, and include the threads and initial message
        const pendingRequests = await prisma.connectionRequest.findMany({
            where: {
                receiverId: userId,
                status: 'PENDING',
                senderId: {
                    notIn: blockedUserIds
                }
            },
            include: {
                sender: true,
                thread: {
                    include: {
                        ThreadParticipant: true,
                        messages: {
                            take: 1,
                            orderBy: { createdAt: 'asc' }
                        }
                    }
                }
            }
        });

        // Decrypting the initial message with each pending request, so that it's visible in plaintext
        const pendingRequestsInitialMessage = pendingRequests.map(req => {
            const firstMessage = req.thread?.messages[0];
            let decrypted = req.message;

            if (firstMessage && key) {
                try {
                    decrypted = decrypt(firstMessage.content, key, firstMessage.iv, firstMessage.authTag) || "Hi, I want to connect!";
                } catch (e) {
                    console.error("Decryption failed");
                }
            }

            return {
                ...req,
                introMessage: decrypted
            };
        });

        // Setting the cache key to the queried requests if the Redis cache was empty, and set an expiration of one hour
        await redis.set(cacheKey, JSON.stringify(pendingRequestsInitialMessage), 'EX', 3600);

        // Send back the data
        return res.status(200).json({
            message: "Requests fetched successfully",
            requests: pendingRequestsInitialMessage
        });
    } catch (error) {
        return res.status(500).json({ message: "Server error", error });
    }
}

// Method that gets the pending requests FROM the logged-in user, including the thread and intro message - p.much a copy of the above function, just tweaked
export const getSentRequests = async (req: Request, res: Response) => {
    try {
        // Get the authenticated user's ID and cache key
        const userId = (req as any).user?.id;

        if (!userId) {
            return res.status(401).json({
                message: "Unauthorized"
            });
        }

        // Use a separate cache key for outgoing requests
        const cacheKey = `user:${userId}:sent-requests`;

        // Check Redis for cached outgoing requests
        const cachedData = await redis.get(cacheKey);

        if (cachedData) {
            return res.status(200).json({
                message: "Sent requests fetched successfully",
                requests: JSON.parse(cachedData)
            });
        }

        // Find pending requests SENT BY the logged-in user
        const pendingRequests = await prisma.connectionRequest.findMany({
            where: {
                senderId: userId,
                status: 'PENDING'
            },
            include: {
                receiver: true,
                thread: {
                    include: {
                        ThreadParticipant: true,
                        messages: {
                            take: 1,
                            orderBy: {
                                createdAt: 'asc'
                            }
                        }
                    }
                }
            }
        });

        // Decrypt the initial message
        const pendingRequestsInitialMessage = pendingRequests.map(req => {
            const firstMessage = req.thread?.messages[0];
            let decrypted = req.message;

            if (firstMessage && key) {
                try {
                    decrypted = decrypt(
                        firstMessage.content,
                        key,
                        firstMessage.iv,
                        firstMessage.authTag
                    ) || "Hi, I want to connect!";
                } catch (e) {
                    console.error("Decryption failed");
                }
            }

            return {
                ...req,
                introMessage: decrypted
            };
        });

        // Cache the outgoing requests for one hour
        await redis.set(
            cacheKey,
            JSON.stringify(pendingRequestsInitialMessage),
            'EX',
            3600
        );

        return res.status(200).json({
            message: "Sent requests fetched successfully",
            requests: pendingRequestsInitialMessage
        });

    } catch (error) {
        console.error("Get Sent Requests Error:", error);

        return res.status(500).json({
            message: "Failed to fetch sent requests",
            error
        });
    }
};