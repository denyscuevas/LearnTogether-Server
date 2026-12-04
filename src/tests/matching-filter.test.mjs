import assert from "node:assert/strict";
import { after, afterEach, mock, test } from "node:test";
import prisma from "../config/prismaClient.ts";

process.env.REDIS_PUBLIC_URL = "redis://127.0.0.1:6379";
const { default: redis } = await import("../services/redis.ts");
redis.disconnect();
const { getFilteredUsers } = await import("../controllers/MatchingController.ts");

const originals = {
    requests: prisma.connectionRequest.findMany,
    profiles: prisma.profile.findMany,
    ratings: prisma.review.groupBy,
};

afterEach(() => {
    prisma.connectionRequest.findMany = originals.requests;
    prisma.profile.findMany = originals.profiles;
    prisma.review.groupBy = originals.ratings;
    mock.restoreAll();
});

after(() => redis.disconnect());

test("filtered profiles include their own rating and online status", async () => {
    prisma.connectionRequest.findMany = mock.fn(async () => []);
    prisma.profile.findMany = mock.fn(async () => [
        { userId: "rated", name: "Alice" },
        { userId: "unrated", name: "Bob" },
        { userId: "also-rated", name: "Charlie" },
    ]);
    prisma.review.groupBy = mock.fn(async () => [
        { reviewee_id: "also-rated", _avg: { rating: 3 }, _count: { rating: 1 } },
        { reviewee_id: "rated", _avg: { rating: 4.5 }, _count: { rating: 2 } },
    ]);
    const pipeline = {
        get: mock.fn(function () { return this; }),
        exec: mock.fn(async () => [[null, "online"], [null, null], [null, null]]),
    };
    mock.method(redis, "pipeline", () => pipeline);
    const res = {
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = JSON.parse(JSON.stringify(body)); return this; },
    };

    await getFilteredUsers({ user: { id: "me" }, query: { major: "Computing" } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, {
        message: "Filtered users retrieved",
        matches: [
            { profile: { userId: "rated", name: "Alice", averageRating: 4.5, reviewCount: 2, onlineStatus: true } },
            { profile: { userId: "unrated", name: "Bob", onlineStatus: false } },
            { profile: { userId: "also-rated", name: "Charlie", averageRating: 3, reviewCount: 1, onlineStatus: false } },
        ],
    });
    assert.equal(prisma.profile.findMany.mock.calls[0].arguments[0].where.major, "Computing");
});
