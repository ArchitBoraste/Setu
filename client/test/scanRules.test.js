import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { SCAN_MESSAGES, SCAN_OUTCOME, hasNativeQrDetector, lookupCode, scanOutcome } from "../src/scan/scanRules.js";
import { CAMERA_MESSAGES, CAMERA_PROBLEM, cameraProblemOf } from "../src/scan/cameraRules.js";

// What a scan means, over the records the list already holds (which are the
// ones this user may see on this phone), and what the camera's failures say.

const RECORDS = [
  { id: "r1", shortCode: "K7QM-00042", payload: { householdName: "Sunita Patil" } },
  { id: "r2", shortCode: "K7QM-00043", payload: {} },
  { id: "r3", shortCode: null, payload: {} },
];

describe("scanOutcome", () => {
  test("a Setu card for a record on the phone opens it", () => {
    const outcome = scanOutcome("SETU:K7QM-00042", RECORDS);
    assert.equal(outcome.kind, SCAN_OUTCOME.OPEN);
    assert.equal(outcome.code, "K7QM-00042");
    assert.equal(outcome.record.id, "r1");
  });

  test("a Setu card for a record not on the phone says so, in the words the screen shows", () => {
    const outcome = scanOutcome("SETU:K7QM-00099", RECORDS);
    assert.equal(outcome.kind, SCAN_OUTCOME.NOT_ON_PHONE);
    assert.equal(outcome.code, "K7QM-00099");
    assert.equal(outcome.message, "Not on this phone: not in your area, or not synced yet");
    assert.equal(outcome.record, undefined);
  });

  test("anything else is refused, and names no record", () => {
    for (const text of ["K7QM-00042", "setu:K7QM-00042", "https://example.com", "", null]) {
      const outcome = scanOutcome(text, RECORDS);
      assert.equal(outcome.kind, SCAN_OUTCOME.INVALID, String(text));
      assert.equal(outcome.message, SCAN_MESSAGES[SCAN_OUTCOME.INVALID]);
      assert.equal(outcome.record, undefined);
      assert.equal(outcome.code, undefined);
    }
  });

  test("a record the user may not see is simply not in their list, so it is 'not on this phone'", () => {
    // The caller passes listRecords(), already scoped: a neighbour area's
    // record never reaches this function.
    const outcome = scanOutcome("SETU:K7QM-00043", RECORDS.filter((r) => r.id !== "r2"));
    assert.equal(outcome.kind, SCAN_OUTCOME.NOT_ON_PHONE);
  });

  test("lookup is by the exact code, never by a search's forgiving match", () => {
    assert.equal(lookupCode("K7QM-0004", RECORDS).kind, SCAN_OUTCOME.NOT_ON_PHONE);
    assert.equal(lookupCode("K7QM-00042", []).kind, SCAN_OUTCOME.NOT_ON_PHONE);
    assert.equal(lookupCode("K7QM-00042", undefined).kind, SCAN_OUTCOME.NOT_ON_PHONE);
  });
});

describe("camera problems", () => {
  test("each getUserMedia failure has its own sentence, and every one offers typing the code", () => {
    const cases = {
      NotAllowedError: CAMERA_PROBLEM.DENIED,
      SecurityError: CAMERA_PROBLEM.DENIED,
      NotFoundError: CAMERA_PROBLEM.NO_CAMERA,
      OverconstrainedError: CAMERA_PROBLEM.NO_CAMERA,
      NotReadableError: CAMERA_PROBLEM.BUSY,
      TypeError: CAMERA_PROBLEM.UNSUPPORTED,
      SomethingNew: CAMERA_PROBLEM.OTHER,
    };
    for (const [name, problem] of Object.entries(cases)) {
      assert.equal(cameraProblemOf({ name }), problem, name);
    }
    assert.equal(cameraProblemOf(undefined), CAMERA_PROBLEM.OTHER);
    for (const problem of Object.values(CAMERA_PROBLEM)) {
      assert.match(CAMERA_MESSAGES[problem], /type the code/i, problem);
    }
  });
});

describe("hasNativeQrDetector", () => {
  test("only a BarcodeDetector that reads qr_code counts", async () => {
    const withFormats = (formats) => ({
      BarcodeDetector: class {
        static async getSupportedFormats() {
          return formats;
        }
      },
    });
    assert.equal(await hasNativeQrDetector(withFormats(["qr_code", "ean_13"])), true);
    assert.equal(await hasNativeQrDetector(withFormats(["ean_13"])), false);
    assert.equal(await hasNativeQrDetector({}), false);
    assert.equal(
      await hasNativeQrDetector({
        BarcodeDetector: class {
          static async getSupportedFormats() {
            throw new Error("not on this platform");
          }
        },
      }),
      false
    );
  });
});
