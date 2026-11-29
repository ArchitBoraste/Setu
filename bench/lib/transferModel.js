// MODELED transfer time. Nothing here is measured.
//
// The bench runs on localhost, where a round trip costs microseconds and
// bandwidth is effectively unlimited, so wall-clock time there says nothing
// about a phone on one bar of 2G. What localhost DOES measure exactly is how
// many requests a sync makes and how many bytes each carries. This turns those
// two measurements into an estimate for a constrained link:
//
//   time = Σ over requests ( RTT + (request bytes + response bytes) × 8 / bandwidth )
//
// Requests are summed because the app sends them strictly one after another: a
// sync never has two requests in flight (see client/src/sync/syncEngine.js).
//
// Deliberately left out, and listed in RESULTS.md as threats to validity:
//   - TCP and TLS connection setup (the model assumes a warm keep-alive
//     connection), TCP slow start, TCP/IP and TLS framing overhead;
//   - loss, retransmission and the radio's own wake-up latency;
//   - server and device processing time (localhost measures those, separately);
//   - asymmetric links: one bandwidth figure is used in both directions.
// Bytes are the HTTP/1.1 bytes the harness counted on the socket: request line,
// headers and body each way.

/**
 * @param {Array<{ reqBytes: number, resBytes: number }>} exchanges
 * @param {{ bandwidthBps: number, rttMs: number }} profile
 * @returns {number} seconds
 */
export function modeledSeconds(exchanges, profile) {
  let seconds = 0;
  for (const exchange of exchanges) {
    const bytes = (exchange.reqBytes ?? 0) + (exchange.resBytes ?? 0);
    seconds += profile.rttMs / 1000 + (bytes * 8) / profile.bandwidthBps;
  }
  return seconds;
}
