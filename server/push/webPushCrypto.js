// Web Push on Node's own crypto: VAPID (RFC 8292) and the aes128gcm message
// encryption (RFC 8291 over RFC 8188). No dependency.
//
// WHY NOT A PACKAGE. `web-push` is MPL-2.0 and brings about ten packages
// (asn1.js, bn.js, jws, https-proxy-agent ...) for what Node 24 already does:
// P-256 ECDH, ES256 signatures in the JOSE byte layout, HKDF and AES-128-GCM.
// What follows is the two RFCs step by step, and server/test/webPushCrypto
// .test.js holds it to RFC 8291's own worked example, byte for byte.
//
// No imports beyond node:crypto, so this is tested without .env or a network.

import crypto from "node:crypto";

// RFC 8188 record size. One record holds any payload we send (a few hundred
// bytes); the header still states it, because a push service reads it.
const RECORD_SIZE = 4096;
// Push services accept at most 4096 bytes of body; leave room for the header
// (86 bytes), the padding delimiter and the GCM tag.
export const MAX_PLAINTEXT_BYTES = 3993;
// RFC 8292 caps a VAPID token's life at 24 hours; 12 leaves room for clock skew.
const VAPID_TOKEN_SECONDS = 12 * 60 * 60;

export function b64urlEncode(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

/** Decodes base64url (padding tolerated); null for anything else. */
export function b64urlDecode(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*={0,2}$/.test(text)) return null;
  return Buffer.from(text.replace(/=+$/, ""), "base64url");
}

function isUncompressedP256Point(bytes) {
  return bytes?.length === 65 && bytes[0] === 0x04;
}

/** A fresh VAPID key pair, as the two base64url strings .env holds. */
export function generateVapidKeys() {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    publicKey: b64urlEncode(ecdh.getPublicKey()),
    privateKey: b64urlEncode(ecdh.getPrivateKey()),
  };
}

/**
 * Checks a VAPID pair and turns it into a signing key.
 *
 * { value: { publicKey, signingKey } } or { error }. The public key must be the
 * one the private key makes: a mismatched pair signs tokens every push service
 * rejects, which would look like "push works nowhere" with nothing in the log.
 */
export function parseVapidKeys({ publicKey, privateKey }) {
  const pub = b64urlDecode(publicKey);
  const priv = b64urlDecode(privateKey);
  if (!isUncompressedP256Point(pub)) {
    return { error: "VAPID_PUBLIC_KEY must be a base64url uncompressed P-256 point (65 bytes)." };
  }
  if (priv?.length !== 32) return { error: "VAPID_PRIVATE_KEY must be 32 bytes, base64url." };

  let derived;
  try {
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.setPrivateKey(priv);
    derived = ecdh.getPublicKey();
  } catch {
    return { error: "VAPID_PRIVATE_KEY is not a valid P-256 private key." };
  }
  if (!derived.equals(pub)) return { error: "VAPID_PUBLIC_KEY does not belong to VAPID_PRIVATE_KEY." };

  const signingKey = crypto.createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: b64urlEncode(priv),
      x: b64urlEncode(pub.subarray(1, 33)),
      y: b64urlEncode(pub.subarray(33, 65)),
    },
    format: "jwk",
  });
  return { value: { publicKey: b64urlEncode(pub), signingKey } };
}

/** "mailto:" or "https:" only, as RFC 8292 asks of the `sub` claim. */
export function isValidVapidSubject(subject) {
  return typeof subject === "string" && /^(mailto:\S+@\S+|https:\/\/\S+)$/.test(subject.trim());
}

/**
 * The Authorization header for one push service (RFC 8292 section 3):
 * `vapid t=<ES256 JWT>, k=<public key>`. The audience is the endpoint's origin,
 * so a token minted for Google's service is useless at Mozilla's.
 */
export function vapidAuthorization({ endpoint, vapid, subject, nowSeconds = Math.floor(Date.now() / 1000) }) {
  const header = b64urlEncode(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64urlEncode(
    JSON.stringify({ aud: new URL(endpoint).origin, exp: nowSeconds + VAPID_TOKEN_SECONDS, sub: subject })
  );
  const signingInput = `${header}.${claims}`;
  // JOSE wants r || s (64 bytes), not the DER that crypto.sign gives by default.
  const signature = crypto.sign("sha256", Buffer.from(signingInput), {
    key: vapid.signingKey,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${signingInput}.${b64urlEncode(signature)}, k=${vapid.publicKey}`;
}

function hkdf(ikm, salt, info, length) {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, length));
}

/**
 * Encrypts one push message for one browser (RFC 8291, aes128gcm).
 *
 * `uaPublic` (65 bytes) and `authSecret` (16 bytes) are the subscription's
 * p256dh and auth. A fresh sender key pair and salt are made per message;
 * `senderPrivateKey` and `salt` exist only so the test can replay the RFC's
 * example. Returns the whole request body: the RFC 8188 header, then the one
 * record.
 */
export function encryptPayload({ uaPublic, authSecret, plaintext, senderPrivateKey, salt }) {
  if (!isUncompressedP256Point(uaPublic)) throw new Error("p256dh is not an uncompressed P-256 point");
  if (authSecret?.length !== 16) throw new Error("auth secret must be 16 bytes");
  const message = Buffer.from(plaintext);
  if (message.length > MAX_PLAINTEXT_BYTES) throw new Error("push payload too large");

  const sender = crypto.createECDH("prime256v1");
  if (senderPrivateKey) sender.setPrivateKey(senderPrivateKey);
  else sender.generateKeys();
  const senderPublic = sender.getPublicKey();
  const recordSalt = salt ?? crypto.randomBytes(16);

  // Section 3.3: the shared secret, bound to both public keys and the auth secret.
  const ecdhSecret = sender.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, senderPublic]);
  const ikm = hkdf(ecdhSecret, authSecret, keyInfo, 32);

  // RFC 8188 section 2.2 and 2.3.
  const cek = hkdf(ikm, recordSalt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(ikm, recordSalt, Buffer.from("Content-Encoding: nonce\0"), 12);

  // One record, so it is the last: the delimiter is 0x02, and no padding.
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(Buffer.concat([message, Buffer.from([0x02])])), cipher.final()]);

  const header = Buffer.alloc(21);
  recordSalt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = senderPublic.length;
  return Buffer.concat([header, senderPublic, ciphertext, cipher.getAuthTag()]);
}

/**
 * The fetch() arguments for one message to one subscription.
 *
 * `topic` lets the push service keep only the newest undelivered message with
 * that topic for a phone that is off (RFC 8030 section 5.4), so a phone that
 * comes back after a day gets one notice, not a pile. `ttlSeconds` is how long
 * the service keeps it at all.
 */
export function buildPushRequest({ subscription, payload, vapid, subject, ttlSeconds, topic, nowSeconds }) {
  const body = encryptPayload({
    uaPublic: b64urlDecode(subscription.p256dh),
    authSecret: b64urlDecode(subscription.auth),
    plaintext: JSON.stringify(payload),
  });
  const headers = {
    Authorization: vapidAuthorization({ endpoint: subscription.endpoint, vapid, subject, nowSeconds }),
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(ttlSeconds),
    Urgency: "normal",
  };
  if (topic) headers.Topic = topic;
  return { url: subscription.endpoint, init: { method: "POST", headers, body } };
}
