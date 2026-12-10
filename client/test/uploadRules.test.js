import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  UPLOAD_STEP,
  allChunksSent,
  chunkCount,
  chunkRange,
  failureMessage,
  planChunks,
  progressOf,
  uploadStep,
} from "../src/photos/uploadRules.js";

// Which chunks of a photo go up, and what a refusal means. The status shape is
// the server's uploadStatus (server/attachments/attachmentRules.js).

const CHUNK = 256 * 1024;

function status({ state = "uploading", full = 600_000, thumb = 20_000, fullHave = [], thumbHave = [] } = {}) {
  const file = (size, have) => {
    const chunks = chunkCount(size, CHUNK);
    const all = Array.from({ length: chunks }, (_, n) => n);
    const received = state === "complete" ? all : have;
    return { size, chunks, received, missing: all.filter((n) => !received.includes(n)) };
  };
  return { id: "p1", status: state, chunkBytes: CHUNK, full: file(full, fullHave), thumb: file(thumb, thumbHave) };
}

describe("chunk arithmetic", () => {
  test("a 600,000-byte photo is three 256 KiB chunks, the last one short", () => {
    assert.equal(chunkCount(600_000, CHUNK), 3);
    assert.deepEqual(chunkRange(600_000, 0, CHUNK), { start: 0, end: CHUNK });
    assert.deepEqual(chunkRange(600_000, 2, CHUNK), { start: 2 * CHUNK, end: 600_000 });
  });

  test("an exact multiple has no empty chunk after it; anything has at least one", () => {
    assert.equal(chunkCount(2 * CHUNK, CHUNK), 2);
    assert.equal(chunkCount(1, CHUNK), 1);
    assert.equal(chunkCount(0, CHUNK), 1);
  });

  test("a chunk past the end, or not a whole number, is refused", () => {
    assert.throws(() => chunkRange(600_000, 3, CHUNK));
    assert.throws(() => chunkRange(600_000, -1, CHUNK));
    assert.throws(() => chunkRange(600_000, 1.5, CHUNK));
  });
});

describe("planChunks: what is left to send", () => {
  test("a fresh upload sends everything, the full image first", () => {
    const plan = planChunks(status());
    assert.deepEqual(
      plan.map(({ variant, n }) => `${variant}:${n}`),
      ["full:0", "full:1", "full:2", "thumb:0"]
    );
    assert.deepEqual(plan[2], { variant: "full", n: 2, start: 2 * CHUNK, end: 600_000 });
  });

  test("resuming after a closed tab sends only what the server does not have", () => {
    const plan = planChunks(status({ fullHave: [0, 2] }));
    assert.deepEqual(
      plan.map(({ variant, n, start, end }) => [variant, n, start, end]),
      [
        ["full", 1, CHUNK, 2 * CHUNK],
        ["thumb", 0, 0, 20_000],
      ]
    );
  });

  test("missing chunks are sent in order whatever order the server listed them", () => {
    const answer = status();
    answer.full.missing = [2, 0, 1];
    assert.deepEqual(
      planChunks(answer).filter((c) => c.variant === "full").map((c) => c.n),
      [0, 1, 2]
    );
  });

  test("a complete upload, or no answer, sends nothing", () => {
    assert.deepEqual(planChunks(status({ state: "complete" })), []);
    assert.deepEqual(planChunks(null), []);
  });

  test("progress counts what the server holds; allChunksSent waits for both files", () => {
    assert.deepEqual(progressOf(status({ fullHave: [0, 1], thumbHave: [] })), { full: 2, thumb: 0 });
    assert.deepEqual(progressOf(status({ state: "complete" })), { full: 3, thumb: 1 });
    assert.equal(allChunksSent(status({ fullHave: [0, 1, 2] })), false);
    assert.equal(allChunksSent(status({ fullHave: [0, 1, 2], thumbHave: [0] })), true);
  });
});

describe("uploadStep: what a refusal means", () => {
  const cases = [
    [404, "not_found", UPLOAD_STEP.RESTART, "forgotten (swept after a day): start again from init"],
    [422, "hash_mismatch", UPLOAD_STEP.RESTART, "joined file wrong: the server dropped the chunks"],
    [422, "chunk_hash_mismatch", UPLOAD_STEP.RESUME, "one chunk damaged on the way"],
    [422, "chunk_size_mismatch", UPLOAD_STEP.RESUME, "one chunk cut short"],
    [409, "missing_chunks", UPLOAD_STEP.RESUME, "complete found a gap"],
    [429, "rate_limited", UPLOAD_STEP.WAIT, "slow down"],
    [429, "daily_cap", UPLOAD_STEP.WAIT, "tomorrow"],
    [503, undefined, UPLOAD_STEP.WAIT, "a server error"],
    [410, "consent_withdrawn", UPLOAD_STEP.DROP, "the record is gone"],
    [422, "not_an_image", UPLOAD_STEP.FAIL, "never sendable as it is"],
    [413, "too_large", UPLOAD_STEP.FAIL, "never sendable as it is"],
    [409, "id_taken", UPLOAD_STEP.FAIL, "someone else's id"],
    [409, "too_many_photos", UPLOAD_STEP.FAIL, "the record is full"],
    [400, "invalid_upload", UPLOAD_STEP.FAIL, "malformed"],
  ];
  for (const [status, reason, step, why] of cases) {
    test(`${status} ${reason ?? ""} -> ${step} (${why})`, () => {
      assert.equal(uploadStep(status, reason), step);
    });
  }

  test("every final failure tells the worker to remove and retake, in a sentence", () => {
    for (const reason of ["too_large", "too_many_photos", "not_an_image", "id_taken", "lost", "anything_else"]) {
      const message = failureMessage(reason);
      assert.match(message, /^[A-Z].*\.$/);
    }
  });
});
