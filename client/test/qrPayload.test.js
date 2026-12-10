import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { encodeQR } from "qr";
import decodeQR from "qr/decode.js";
import { MAX_QR_PAYLOAD_LENGTH, QR_PREFIX, buildQrPayload, parseQrPayload } from "../src/records/qrPayload.js";

// What a household card's QR says, and what a scanner accepts: exactly
// "SETU:" and a short code, nothing personal, nothing else.

describe("buildQrPayload", () => {
  test("is the prefix and the code, nothing else", () => {
    assert.equal(QR_PREFIX, "SETU:");
    assert.equal(buildQrPayload("K7QM-00042"), "SETU:K7QM-00042");
    assert.equal(buildQrPayload("ZZZZ-00001"), "SETU:ZZZZ-00001");
    assert.equal(buildQrPayload("K7QM-123456"), "SETU:K7QM-123456");
  });

  test("no code, or a malformed one, is no payload", () => {
    for (const code of [null, undefined, "", "k7qm-00042", "K7QM-42", "K7QM00042", "KIQM-00042", "K7QM-00000", 42]) {
      assert.equal(buildQrPayload(code), null, String(code));
    }
  });

  test("the longest code still fits the stated limit", () => {
    const longest = buildQrPayload("K7QM-999999999999999");
    assert.equal(longest.length, MAX_QR_PAYLOAD_LENGTH);
  });
});

describe("parseQrPayload", () => {
  test("reads back exactly what buildQrPayload wrote", () => {
    for (const code of ["K7QM-00042", "ZZZZ-00001", "A000-99999", "K7QM-100000"]) {
      assert.equal(parseQrPayload(buildQrPayload(code)), code);
    }
  });

  test("refuses anything that is not a Setu card", () => {
    for (const text of [
      null,
      undefined,
      42,
      "",
      "K7QM-00042", // no prefix
      "setu:K7QM-00042", // lower-case prefix
      "SETU: K7QM-00042",
      " SETU:K7QM-00042",
      "SETU:K7QM-00042\n",
      "SETU:k7qm-00042", // lower-case code
      "SETU:K7QM00042", // no dash
      "SETU:K7QM-42", // not padded
      "SETU:K7QM-00042-1",
      "SETU:KIQM-00042", // I is not Crockford base32
      "SETU:K7QM-00000", // counter 0
      "https://setu.example/r/K7QM-00042",
      "SETU:https://evil.example/K7QM-00042",
      "SETU:" + "K7QM-" + "1".repeat(16), // longer than any counter
      "SETU:" + "x".repeat(10_000),
      "WIFI:S:home;T:WPA;P:secret;;",
    ]) {
      assert.equal(parseQrPayload(text), null, JSON.stringify(text));
    }
  });
});

describe("a printed QR reads back as the same code", () => {
  // The card's encoder and the fallback scanner's decoder, end to end: draw
  // the symbol as a camera might see it (black on white, scaled, with its
  // quiet zone) and decode it.
  function render(matrix, scale = 6, quiet = 4) {
    const size = (matrix.length + quiet * 2) * scale;
    const data = new Uint8ClampedArray(size * size * 4).fill(255);
    matrix.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (!dark) return;
        for (let dy = 0; dy < scale; dy += 1) {
          for (let dx = 0; dx < scale; dx += 1) {
            const i = (((y + quiet) * scale + dy) * size + (x + quiet) * scale + dx) * 4;
            data[i] = data[i + 1] = data[i + 2] = 0;
          }
        }
      })
    );
    return { width: size, height: size, data };
  }

  test("for several codes", () => {
    for (const code of ["K7QM-00042", "ZZZZ-00001", "HXQ9-123456"]) {
      const payload = buildQrPayload(code);
      const text = decodeQR(render(encodeQR(payload, "raw", { ecc: "medium" })));
      assert.equal(parseQrPayload(text), code);
    }
  });
});
