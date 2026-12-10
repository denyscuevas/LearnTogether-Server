import type { Request, Response } from "express";
import { blockUser, unblockUser } from "../services/block.ts";
import redis from "../services/redis.ts";

// Invalidates the cache for recommendations and requests for both users involved in a block
async function invalidateBlockCaches(userAId: string, userBId: string) {
    await redis.del(
        `recommendation:${userAId}`,
        `recommendation:${userBId}`,
        `user:${userAId}:requests`,
        `user:${userBId}:requests`
    );
}

// Handles the blocking of a user
export const handleBlockUser = async (req: Request, res: Response) => {
    try {
        const blockerId = (req as any).user?.id;
        const blockedId = req.params.userId || req.body?.userId;

        if (!blockerId) {
            return res.status(401).json({ message: "Unauthorized" });
        }
        if (!blockedId) {
            return res.status(400).json({ message: "Target user ID is required" });
        }
        if (blockerId === blockedId) {
            return res.status(400).json({ message: "You cannot block yourself" });
        }

        const block = await blockUser(blockerId, blockedId);
        await invalidateBlockCaches(blockerId, blockedId);

        return res.status(201).json({ message: "User blocked", block });
    } catch (error: any) {
        if (error?.code === "P2002") {
            return res.status(409).json({ message: "User is already blocked" });
        }
        return res.status(500).json({ message: "Failed to block user" });
    }
};

// Handles the unblocking of a user
export const handleUnblockUser = async (req: Request, res: Response) => {
    try {
        const blockerId = (req as any).user?.id;
        const blockedId = req.params.userId || req.body?.userId;

        if (!blockerId) {
            return res.status(401).json({ message: "Unauthorized" });
        }
        if (!blockedId) {
            return res.status(400).json({ message: "Target user ID is required" });
        }

        await unblockUser(blockerId, blockedId);
        await invalidateBlockCaches(blockerId, blockedId);

        return res.status(200).json({ message: "User unblocked" });
    } catch (error: any) {
        if (error?.code === "P2025") {
            return res.status(404).json({ message: "Block not found" });
        }
        return res.status(500).json({ message: "Failed to unblock user" });
    }
};