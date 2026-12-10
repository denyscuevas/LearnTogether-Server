import express from 'express';
import {Server} from "socket.io"
import jwt from "jsonwebtoken";
import prisma from "../config/prismaClient.ts";
import {createMessage} from "../services/message.ts";
import {hasBlockBetween} from "../services/block.ts";
import {isSuspended} from "../services/accountStatus.ts";
import {deleteOnlineStatus, deleteSocket, setOnlineStatus, setSocket} from "./redisSocketService.ts";

async function threadHasBlock(threadId: string, userId: string): Promise<boolean> {
    if (!threadId || !userId) return false;

    const participants = await prisma.threadParticipant.findMany({
        where: { threadId },
        select: { profileId: true }
    });

    const other = participants.find(p => p.profileId !== userId);
    if (!other) return false;

    return await hasBlockBetween(userId, other.profileId);
}

// The socket server runs withing this function
export function startSocketServer(ioServer: Server) {

    // Middleware to authenticate socket connections using JWT tokens
    ioServer.use(async (socket, next) => {
        try {
            const token = socket.handshake.auth.token

            if (!process.env.JWT_SECRET) {
                throw new Error("JWT_SECRET is not defined");
            }

            // Decode the JWT token and verify its authenticity
            const decoded = jwt.verify(token!, process.env.JWT_SECRET) as any;

            // Suspended users are not allowed to connect
            if (await isSuspended(decoded.id)) {
                return next(new Error("Account suspended"));
            }
            // Set the socket's id to the user's id retrieved from the JWT
            socket.data.userId = decoded.id;
            next();
        } catch (e) {
            const error = new Error("Not authorized")
            next(error)
        }
    })


    ioServer.on('connection', socket => {
        // Get the user's id from the socket's data object
        const userId = socket.data.userId;

        // Store the socket id in Redis
        setSocket(userId, socket.id).then(() => console.log('Socket set for user:', userId))

        console.log('Socket connected:', userId)
        // Sets the user's online status to true in Redis
        setOnlineStatus(socket.data.userId).then(() => console.log('User online status set to true'))

        // Join a room. Emitted when a user enters a thread
        socket.on('join_room', async roomId => {
            try {
                if (await threadHasBlock(roomId, userId)) return;
                socket.join(roomId)
                console.log('User joined room:', roomId)
            } catch (e) {
                console.error("Join room block check failed:", e);
            }
        })

        // Leave a room. Emitted when a user leaves a thread
        socket.on('leave_room', roomId => {
            socket.leave(roomId)
            console.log('User left room:', roomId)
        })

        // Emitted when a user starts typing. Used for typing indicators on the frontend
        socket.on('typing', async threadId => {
            try {
                if (await threadHasBlock(threadId, userId)) return;
                ioServer.to(threadId).emit('incoming_typing', {threadId, userId})
            } catch (e) {
                console.error("Typing block check failed:", e);
            }
        })

        // Sends a message to clients in the room
        socket.on('send_message', async data => {
            try {
                console.log("DATA", data.threadId, userId, data.content)
                if (!data?.threadId || !data?.content) return;

                if (await threadHasBlock(data.threadId, userId)) {
                    socket.emit('message_error', "Cannot send message to this user.");
                    return;
                }

                // Create a new message in the db with the data provided by the client
                const message = await createMessage(
                    {
                        threadId: data.threadId,
                        senderId: userId,
                        content: data.content
                    }
                )

                console.log('Message created:', message)
                // Send the message to the room
                ioServer.to(data.threadId).emit('incoming_message', message)
            } catch (e) {
                //  If an error occurs, send an error message to the client
                socket.emit('message_error', "An error occurred while sending your message. Please try again later.")
            }
        })

        // cleanup when the user disconnects
        socket.on('disconnect', () => {
            // Remove the user's online status from Redis
            deleteOnlineStatus(userId).then(() => console.log('User online status set to false'))

            // Remove the socket id from Redis
            deleteSocket(userId).then(() => console.log('Redis socket key deleted for user:', userId))
        })
    })
}