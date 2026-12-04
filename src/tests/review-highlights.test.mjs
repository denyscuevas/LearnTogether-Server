import assert from "node:assert/strict";
import { mock, test } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";

process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
process.env.REDIS_PUBLIC_URL = "redis://127.0.0.1:6379";
process.env.JWT_SECRET = "test-only-secret";

let inferenceCalls = 0;
let failInference = false;
mock.module("@huggingface/transformers", {
    namedExports: {
        pipeline: async () => async (texts) => {
            inferenceCalls++;
            if (failInference) throw new Error("model failure");
            return { tolist: () => texts.map(() => [1, 0]) };
        },
    },
});

const { default: redis } = await import("../services/redis.ts");
redis.disconnect();
const { default: prisma } = await import("../config/prismaClient.ts");
const { generateReviewHighlights } = await import("../services/reviewHighlights.ts");
const { default: router } = await import("../routes/review.ts");

test("extracts distinct review words and avoids negated or named candidates", async () => {
    const reviews = [
        { comments: "Not patient but helpful and knowledgeable.", reviewer: { name: "Alice" } },
        { comments: "Helpful, supportive and well prepared.", reviewer: { name: "Bob" } },
        { comments: "Friendly and professional.", reviewer: { name: "Carol" } },
    ];
    const highlights = await generateReviewHighlights(reviews, "Test Tutor");
    assert.equal(highlights.length, 5);
    assert.equal(new Set(highlights).size, 5);
    assert.ok(highlights.includes("helpful"));
    assert.ok(!highlights.includes("patient"));

    const sparse = await generateReviewHighlights([
        { comments: "Alice is helpful.", reviewer: { name: "Alice" } },
    ], "Test Tutor");
    assert.deepEqual(sparse, ["helpful"]);
    assert.deepEqual(await generateReviewHighlights([
        { comments: null, reviewer: { name: "Alice" } },
        { comments: "  ", reviewer: { name: "Bob" } },
    ], "Test Tutor"), []);
});

test("highlights route authenticates, caches by review contents, and reports failures", async () => {
    const originalProfile = prisma.profile.findUnique;
    const originalReviews = prisma.review.findMany;
    const cache = new Map();
    let comments = "Helpful and knowledgeable.";
    prisma.profile.findUnique = mock.fn(async ({ where }) =>
        where.userId === "missing" ? null : { name: "Tutor" });
    prisma.review.findMany = mock.fn(async () => [
        { comments, reviewer: { name: "Alice" } },
    ]);
    mock.method(redis, "get", async key =>
        key.startsWith("suspended:") ? "0" : cache.get(key) ?? null);
    mock.method(redis, "set", async (key, value) => {
        cache.set(key, value);
        return "OK";
    });

    const app = express();
    app.use("/api/reviews", router);
    const server = await new Promise(resolve => {
        const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    const url = `http://127.0.0.1:${server.address().port}/api/reviews`;
    const headers = { Authorization: `Bearer ${jwt.sign({ id: "viewer" }, process.env.JWT_SECRET)}` };
    try {
        assert.equal((await fetch(`${url}/target/highlights`)).status, 401);
        assert.equal((await fetch(`${url}/missing/highlights`, { headers })).status, 404);

        const before = inferenceCalls;
        const first = await fetch(`${url}/target/highlights`, { headers });
        assert.equal(first.status, 200);
        assert.deepEqual(await first.json(), { userId: "target", highlights: ["helpful", "knowledgeable"] });
        assert.equal(inferenceCalls, before + 1);
        const query = prisma.review.findMany.mock.calls[0].arguments[0];
        assert.equal(query.where.reviewee_id, "target");
        assert.equal(query.take, 50);
        assert.ok([...cache.keys()].every(key => !key.includes(comments)));

        const cached = await fetch(`${url}/target/highlights`, { headers });
        assert.equal(cached.status, 200);
        assert.deepEqual(await cached.json(), { userId: "target", highlights: ["helpful", "knowledgeable"] });
        assert.equal(inferenceCalls, before + 1);

        comments = "Supportive.";
        const updated = await fetch(`${url}/target/highlights`, { headers });
        assert.deepEqual(await updated.json(), { userId: "target", highlights: ["supportive"] });
        assert.equal(inferenceCalls, before + 2);

        comments = "Friendly.";
        failInference = true;
        mock.method(console, "error", () => {});
        const failure = await fetch(`${url}/target/highlights`, { headers });
        assert.equal(failure.status, 500);
        assert.deepEqual(await failure.json(), { message: "Failed to generate review highlights" });
        assert.equal(console.error.mock.callCount(), 1);
    } finally {
        failInference = false;
        prisma.profile.findUnique = originalProfile;
        prisma.review.findMany = originalReviews;
        mock.restoreAll();
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        redis.disconnect();
    }
});
