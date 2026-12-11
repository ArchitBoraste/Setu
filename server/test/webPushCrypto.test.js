import { describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  b64urlDecode,
  b64urlEncode,
  buildPushRequest,
  encryptPayload,
  generateVapidKeys,
  isValidVapidSubject,
  parseVapidKeys,
  vapidAuthorization,
} from "../push/webPushCrypto.js";

// Web Push on Node's own crypto, held to the RFCs' own examples, and the
// receiving side done independently here to show a browser could read it.

// RFC 8291, Appendix A: every input and the exact message it must produce.
const RFC8291 = {
  plaintext: "When I grow up, I want to be a watermelon",
  senderPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  authSecret: "BTBZMqHH6r4Tts7J_aSIgg",
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

// What a browser does with the body: RFC 8291 from the receiving side.
function decryptAsBrowser(body, { uaPrivate, authSecret }) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const senderPublic = body.subarray(21, 21 + idlen);
  const record = body.subarray(21 + idlen);
  const ua = crypto.createECDH("prime256v1");
  ua.setPrivateKey(uaPrivate);
  const secret = ua.computeSecret(senderPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), senderPublic]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", secret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  assert.equal(padded[padded.length - 1], 0x02, "the last record's delimiter");
  return padded.subarray(0, padded.length - 1).toString();
}

describe("aes128gcm (RFC 8291)", () => {
  test("reproduces RFC 8291 Appendix A byte for byte", () => {
    const body = encryptPayload({
      uaPublic: b64urlDecode(RFC8291.uaPublic),
      authSecret: b64urlDecode(RFC8291.authSecret),
      plaintext: RFC8291.plaintext,
      senderPrivateKey: b64urlDecode(RFC8291.senderPrivate),
      salt: b64urlDecode(RFC8291.salt),
    });
    assert.equal(b64urlEncode(body), RFC8291.body);
  });

  test("a fresh message decrypts on the receiving side, with a new salt and sender key each time", () => {
    const ua = crypto.createECDH("prime256v1");
    ua.generateKeys();
    const authSecret = crypto.randomBytes(16);
    const a = encryptPayload({ uaPublic: ua.getPublicKey(), authSecret, plaintext: '{"v":1}' });
    const b = encryptPayload({ uaPublic: ua.getPublicKey(), authSecret, plaintext: '{"v":1}' });
    assert.notDeepEqual(a.subarray(0, 16), b.subarray(0, 16));
    assert.equal(decryptAsBrowser(a, { uaPrivate: ua.getPrivateKey(), authSecret }), '{"v":1}');
    assert.equal(a.readUInt32BE(16), 4096);
  });

  test("refuses keys of the wrong shape and payloads too large for a push service", () => {
    const authSecret = crypto.randomBytes(16);
    assert.throws(() => encryptPayload({ uaPublic: Buffer.alloc(33), authSecret, plaintext: "x" }));
    const ua = crypto.createECDH("prime256v1");
    ua.generateKeys();
    assert.throws(() => encryptPayload({ uaPublic: ua.getPublicKey(), authSecret: Buffer.alloc(8), plaintext: "x" }));
    assert.throws(() => encryptPayload({ uaPublic: ua.getPublicKey(), authSecret, plaintext: "x".repeat(5000) }));
  });
});

describe("VAPID (RFC 8292)", () => {
  test("a generated pair parses, and a mismatched pair is refused", () => {
    const one = generateVapidKeys();
    const two = generateVapidKeys();
    assert.ok(parseVapidKeys(one).value);
    assert.match(parseVapidKeys({ publicKey: one.publicKey, privateKey: two.privateKey }).error, /does not belong/);
    assert.ok(parseVapidKeys({ publicKey: "nope", privateKey: one.privateKey }).error);
    assert.ok(parseVapidKeys({ publicKey: one.publicKey, privateKey: "AAAA" }).error);
  });

  test("the token is an ES256 JWT for the endpoint's origin, verifiable with the public key", () => {
    const keys = generateVapidKeys();
    const vapid = parseVapidKeys(keys).value;
    const header = vapidAuthorization({
      endpoint: "https://fcm.googleapis.com/fcm/send/abc",
      vapid,
      subject: "mailto:admin@example.org",
      nowSeconds: 1_700_000_000,
    });
    const [, token, k] = header.match(/^vapid t=([^,]+), k=(.+)$/);
    assert.equal(k, keys.publicKey);
    const [h, c, s] = token.split(".");
    assert.deepEqual(JSON.parse(Buffer.from(h, "base64url")), { typ: "JWT", alg: "ES256" });
    const claims = JSON.parse(Buffer.from(c, "base64url"));
    assert.equal(claims.aud, "https://fcm.googleapis.com");
    assert.equal(claims.sub, "mailto:admin@example.org");
    assert.ok(claims.exp - 1_700_000_000 <= 24 * 60 * 60, "at most 24 hours (RFC 8292)");

    const pub = b64urlDecode(keys.publicKey);
    const verifyKey = crypto.createPublicKey({
      key: { kty: "EC", crv: "P-256", x: b64urlEncode(pub.subarray(1, 33)), y: b64urlEncode(pub.subarray(33)) },
      format: "jwk",
    });
    assert.ok(
      crypto.verify("sha256", Buffer.from(`${h}.${c}`), { key: verifyKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"))
    );
  });

  test("the subject must be mailto: or https:", () => {
    assert.equal(isValidVapidSubject("mailto:admin@example.org"), true);
    assert.equal(isValidVapidSubject("https://setu.example.org"), true);
    assert.equal(isValidVapidSubject("http://setu.example.org"), false);
    assert.equal(isValidVapidSubject("admin@example.org"), false);
  });

  test("buildPushRequest sets the headers a push service needs", () => {
    const vapid = parseVapidKeys(generateVapidKeys()).value;
    const ua = crypto.createECDH("prime256v1");
    ua.generateKeys();
    const { url, init } = buildPushRequest({
      subscription: {
        endpoint: "https://updates.push.services.mozilla.com/wpush/v2/abc",
        p256dh: b64urlEncode(ua.getPublicKey()),
        auth: b64urlEncode(crypto.randomBytes(16)),
      },
      payload: { v: 1, title: "Setu" },
      vapid,
      subject: "mailto:a@b.org",
      ttlSeconds: 86400,
      topic: "setu-updates",
    });
    assert.equal(url, "https://updates.push.services.mozilla.com/wpush/v2/abc");
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Encoding"], "aes128gcm");
    assert.equal(init.headers.TTL, "86400");
    assert.equal(init.headers.Topic, "setu-updates");
    assert.match(init.headers.Authorization, /^vapid t=/);
  });
});
