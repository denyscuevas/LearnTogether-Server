import express from "express";
import { requireAuth } from "../middleware/verifyUserMiddleware.ts";
import { handleBlockUser, handleUnblockUser } from "../controllers/BlockController.ts";

const router = express.Router();

// POST route to block a user
router.post("/:userId", requireAuth, handleBlockUser);
// DELETE route to unblock a user
router.delete("/:userId", requireAuth, handleUnblockUser);

export default router;