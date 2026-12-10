// The fallback QR reader, for browsers with no native BarcodeDetector (iPhones,
// desktop Chrome on Windows). Its own lazy chunk, qrDecoder-*.js, about 16 KB
// gzipped: a phone with a native detector never downloads it.
//
// It is not in the precache, so warmFieldChunks() (scan/warmFieldChunks.js)
// fetches it once after an online sign-in on exactly the phones that need it,
// and the service worker keeps it (vite.config.js). Scanning then works
// offline from the first time it is needed, not the second.
//
// qr's ponyfill has the native class's shape (detect() resolves to
// [{ rawValue }]), so ScanScreen.jsx drives either one the same way.

export { BarcodeDetector } from "qr/decode.js";
