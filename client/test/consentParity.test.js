import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { sha256Hex } from "../src/lib/sha256.js";
import * as device from "../src/consent/consentRules.js";
import * as server from "../../server/consent/consentRules.js";

// A new record carries the SHA-256 of the consent statement the worker read
// out, computed on the phone, offline. The server recomputes it from the
// statement it published and refuses the record, consent_missing, if the two
// differ. A phone that hashed one Devanagari conjunct differently would have
// every record it captured refused, for good, so the phone's own SHA-256
// (lib/sha256.js, no dependency) is held to Node's here, and the block check
// to the server's.

const STATEMENTS = [
  "",
  "a",
  "abc",
  "We will ask about your household. You may stop at any time.",
  "आम्ही तुमच्या कुटुंबाविषयी काही प्रश्न विचारू. तुम्ही कधीही थांबवू शकता.",
  "हम आपके परिवार के बारे में कुछ प्रश्न पूछेंगे।",
  "क्षत्रिय श्री ज्ञान",
  "सुनीता".normalize("NFD"),
  "😀 emoji and ZWJ 👨‍👩‍👧",
  "line one\nline two\r\nline three\ttab",
  "\uD800 lone surrogate",
  // Lengths around SHA-256's 64-byte blocks and its 56-byte padding edge.
  "x".repeat(55),
  "x".repeat(56),
  "x".repeat(63),
  "x".repeat(64),
  "x".repeat(65),
  "क".repeat(19), // 57 bytes
  "y".repeat(2000),
];

const nodeSha = (text) => createHash("sha256").update(String(text), "utf8").digest("hex");

describe("statement hash", () => {
  test("the phone's SHA-256 is Node's, over every script and block boundary", () => {
    for (const text of STATEMENTS) {
      assert.equal(sha256Hex(text), nodeSha(text), JSON.stringify(text.slice(0, 20)));
    }
  });

  test("the known answers", () => {
    assert.equal(
      sha256Hex(""),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert.equal(
      sha256Hex("abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });

  test("the phone's statementHash is the server's", () => {
    for (const text of STATEMENTS) {
      assert.equal(device.statementHash(text), server.statementHash(text));
    }
  });
});

const USER = "5e4d3c2b-1a09-4f8e-9d7c-6b5a4f3e2d1c";
const STATEMENT = "आम्ही तुमच्या कुटुंबाविषयी काही प्रश्न विचारू.";
const DEFINITION = { formType: "household_survey", version: 3, consent: { required: true, statement: STATEMENT } };

function block(overrides = {}) {
  return {
    given: true,
    method: "verbal",
    formVersion: 3,
    statementHash: server.statementHash(STATEMENT),
    capturedBy: USER,
    capturedAt: "2026-12-10T08:30:00.000Z",
    ...overrides,
  };
}

const BLOCKS = [
  block(),
  block({ given: false }),
  block({ given: "true" }),
  block({ method: "written" }),
  block({ formVersion: 2 }),
  block({ formVersion: "3" }),
  block({ statementHash: server.statementHash(`${STATEMENT} `) }),
  block({ statementHash: "ABC" }),
  block({ statementHash: server.statementHash(STATEMENT).toUpperCase() }),
  block({ capturedBy: "not-a-uuid" }),
  block({ capturedAt: "2026-12-10 08:30:00" }),
  block({ extra: 1 }),
  Object.fromEntries(Object.entries(block()).filter(([key]) => key !== "method")),
  null,
  undefined,
  "consent",
  [],
  {},
];

describe("consent block check", () => {
  const expected = { formVersion: 3, statementHash: server.statementHash(STATEMENT) };

  test("the phone refuses exactly what the server refuses", () => {
    for (const candidate of BLOCKS) {
      assert.equal(
        device.checkConsentBlock(candidate, expected) === null,
        server.checkConsentBlock(candidate, expected) === null,
        JSON.stringify(candidate)
      );
    }
  });

  test("a block the phone builds passes the server's check", () => {
    const built = device.buildConsentBlock({ definition: DEFINITION, userId: USER, now: new Date(Date.UTC(2026, 11, 10, 8, 30)) });
    assert.equal(server.checkConsentBlock(built, expected), null);
    assert.deepEqual(Object.keys(built).sort(), [...server.CONSENT_KEYS].sort());
  });

  test("a block built for another version or wording is refused", () => {
    const otherVersion = device.buildConsentBlock({ definition: { ...DEFINITION, version: 2 }, userId: USER });
    const otherWords = device.buildConsentBlock({
      definition: { ...DEFINITION, consent: { required: true, statement: `${STATEMENT}!` } },
      userId: USER,
    });
    assert.notEqual(server.checkConsentBlock(otherVersion, expected), null);
    assert.notEqual(server.checkConsentBlock(otherWords, expected), null);
  });

  test("the same keys, method and withdrawal limits", () => {
    assert.deepEqual(device.CONSENT_KEYS, server.CONSENT_KEYS);
    assert.deepEqual(device.CONSENT_METHOD, server.CONSENT_METHOD);
    assert.deepEqual(device.WITHDRAWAL_REASON, server.WITHDRAWAL_REASON);
  });

  test("withdrawal reasons are judged alike", () => {
    for (const reason of [undefined, "", "ab", " abc ", "x".repeat(500), "x".repeat(501), "परत"]) {
      assert.equal(
        device.withdrawalReasonProblem(reason) === null,
        server.validateWithdrawalInput({ reason }).error === undefined,
        String(reason)
      );
    }
  });
});

describe("whether a form version asks", () => {
  test("only a version with consent required and a statement", () => {
    assert.equal(device.consentRequired(DEFINITION), true);
    assert.equal(device.consentRequired({ ...DEFINITION, consent: { required: false, statement: STATEMENT } }), false);
    assert.equal(device.consentRequired({ ...DEFINITION, consent: { required: true, statement: "" } }), false);
    assert.equal(device.consentRequired({ version: 1, fields: [] }), false);
    assert.equal(device.consentRequired(null), false);
  });
});
