import express from "express";
import { requireAuth } from "../middleware/verifyUserMiddleware.ts";
import { createReview, getReviewHighlights, getReviews } from "../controllers/ReviewController.ts";
import { limiter } from "../middleware/endpointRateLimiter.ts";

// Express router paths for profiles routes
const router = express.Router();


// should getting reviews for your own profile fall under profile endpoint??


// The profile-related routes related to CREATE, READ, and UPDATE
router.post("/", requireAuth, createReview);
router.get("/me", requireAuth, getReviews);
router.get("/:userId/highlights", requireAuth, limiter(60 * 1000, 30, "Too many requests. Please slow down.", "rate_limit:review_highlights:"), getReviewHighlights);
router.get("/:userId", requireAuth, getReviews);

export default router;