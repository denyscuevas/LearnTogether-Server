import { pipeline } from "@huggingface/transformers";
import nlp from "compromise";

type ReviewText = {
    comments: string | null;
    reviewer: { name: string };
};

const MODEL = "Xenova/all-MiniLM-L6-v2";
const MAX_COMMENT_LENGTH = 500;
const MAX_CANDIDATES = 50;
const BATCH_SIZE = 16;
const negation = /\b(?:no|not|never|neither|nor|without|cannot|[a-z]+n['’]t)\b/i;
const wordPattern = /[a-z]+/g;

let extractorPromise: ReturnType<typeof loadExtractor> | undefined;

function loadExtractor() {
    return pipeline("feature-extraction", MODEL, { dtype: "q8" });
}

async function getExtractor() {
    if (!extractorPromise) {
        extractorPromise = loadExtractor().catch(error => {
            extractorPromise = undefined;
            throw error;
        });
    }
    return extractorPromise;
}

export async function generateReviewHighlights(reviews: ReviewText[], profileName: string): Promise<string[]> {
    const excludedNames = new Set(
        [profileName, ...reviews.map(review => review.reviewer.name)]
            .flatMap(name => name.toLowerCase().match(wordPattern) ?? [])
    );
    const frequencies = new Map<string, number>();
    const texts: string[] = [];

    for (const review of reviews) {
        const text = review.comments?.trim().slice(0, MAX_COMMENT_LENGTH);
        if (!text) continue;

        texts.push(text);
        const wordsInReview = new Set<string>();
        const clauses = text.split(/[.!?;,\n]+|\b(?:but|however)\b/i);
        for (const clause of clauses) {
            if (negation.test(clause)) continue;
            const doc = nlp(clause);
            const people = new Set(
                doc.people().out("array").flatMap((name: string) => name.toLowerCase().match(wordPattern) ?? [])
            );
            for (const adjective of doc.adjectives().out("array")) {
                const word = adjective.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, "");
                if (/^[a-z]{3,}$/.test(word) && !excludedNames.has(word) && !people.has(word)) {
                    wordsInReview.add(word);
                }
            }
        }
        for (const word of wordsInReview) {
            frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
        }
    }

    const candidates = [...frequencies.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, MAX_CANDIDATES);
    if (candidates.length === 0) return [];

    const extractor = await getExtractor();
    const inputs = [...texts, ...candidates.map(([word]) => word)];
    const vectors: number[][] = [];
    for (let i = 0; i < inputs.length; i += BATCH_SIZE) {
        const output = await extractor(inputs.slice(i, i + BATCH_SIZE), { pooling: "mean", normalize: true });
        vectors.push(...output.tolist());
    }

    const reviewVectors = vectors.slice(0, texts.length);
    return candidates.map(([word, frequency], index) => {
        const candidateVector = vectors[texts.length + index]!;
        const similarity = reviewVectors.reduce((total, vector) =>
            total + candidateVector.reduce((sum, value, i) => sum + value * vector[i]!, 0), 0
        ) / reviewVectors.length;
        return { word, score: similarity + 0.1 * frequency / texts.length };
    })
        .sort((a, b) => b.score - a.score || a.word.localeCompare(b.word))
        .slice(0, 5)
        .map(result => result.word);
}
