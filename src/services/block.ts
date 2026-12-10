import prisma from "../config/prismaClient.ts";

// Block a user and clean up existing requests, notifications, and threads between them
export async function blockUser(blockerId: string, blockedId: string) {
    if (blockerId === blockedId) {
        throw new Error("You cannot block yourself.");
    }

    return await prisma.$transaction(async (tx) => {
        // 1. Create the block record (upsert avoids P2002 if already blocked)
        const block = await tx.userBlock.upsert({
            where: {
                blockerId_blockedId: {
                    blockerId,
                    blockedId,
                },
            },
            update: {},
            create: {
                blockerId,
                blockedId,
            },
        });

        // 2. Find any threads shared by both users
        const sharedThreads = await tx.thread.findMany({
            where: {
                AND: [
                    { ThreadParticipant: { some: { profileId: blockerId } } },
                    { ThreadParticipant: { some: { profileId: blockedId } } },
                ],
            },
            select: { id: true },
        });
        const sharedThreadIds = sharedThreads.map((t) => t.id);

        // 3. Delete connection requests between both users (in either direction)
        await tx.connectionRequest.deleteMany({
            where: {
                OR: [
                    { senderId: blockerId, receiverId: blockedId },
                    { senderId: blockedId, receiverId: blockerId },
                ],
            },
        });

        // 4. Delete notifications between both users (in either direction)
        await tx.notification.deleteMany({
            where: {
                OR: [
                    { senderId: blockerId, recipientId: blockedId },
                    { senderId: blockedId, recipientId: blockerId },
                ],
            },
        });

        // 5. Delete messages, participants, and threads shared by both users
        if (sharedThreadIds.length > 0) {
            await tx.message.deleteMany({
                where: { threadId: { in: sharedThreadIds } },
            });

            await tx.threadParticipant.deleteMany({
                where: { threadId: { in: sharedThreadIds } },
            });

            await tx.thread.deleteMany({
                where: { id: { in: sharedThreadIds } },
            });
        }

        return block;
    });
}

// Unblock a user
export async function unblockUser(blockerId: string, blockedId: string) {
    return await prisma.userBlock.delete({
        where: {
            blockerId_blockedId: {
                blockerId,
                blockedId,
            },
        },
    });
}

// Helper function to check if there is a block between two users
export async function hasBlockBetween(userAId: string, userBId: string): Promise<boolean> {
    if (!userAId || !userBId) {
        return false;
    }

    const existingBlock = await prisma.userBlock.findFirst({
        where: {
            OR: [
                { blockerId: userAId, blockedId: userBId },
                { blockerId: userBId, blockedId: userAId },
            ],
        },
        select: { id: true },
    });

    return Boolean(existingBlock);
}

// Gets a list of every user ID that this user has blocked or that has blocked this user
export async function getBlockedUserIds(userId: string): Promise<string[]> {
    const blocks = await prisma.userBlock.findMany({
        where: {
            OR: [
                { blockerId: userId },
                { blockedId: userId },
            ],
        },
        select: {
            blockerId: true,
            blockedId: true,
        },
    });

    return blocks.map((b: { blockerId: string; blockedId: string }) =>
        b.blockerId === userId ? b.blockedId : b.blockerId
    );
}