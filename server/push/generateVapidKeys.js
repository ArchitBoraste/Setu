// Prints a new VAPID key pair for server/.env. Run once per deployment:
//
//   npm run push:keys --workspace server
//
// Writes nothing. Changing the pair later invalidates every subscription
// (browsers bind a subscription to the public key), so phones have to turn
// notifications on again.

import { generateVapidKeys } from "./webPushCrypto.js";

const { publicKey, privateKey } = generateVapidKeys();
console.log("# Paste into server/.env. Keep VAPID_PRIVATE_KEY secret.");
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log("VAPID_SUBJECT=mailto:admin@example.org");
