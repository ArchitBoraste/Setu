import http from "node:http";
import { performance } from "node:perf_hooks";

// An HTTP/1.1 client that counts the bytes it puts on and takes off the wire.
//
// fetch() (undici) does not expose byte counts, so this uses node:http, one
// keep-alive socket per simulated device, and reads the socket's own counters.
// bytesWritten and bytesRead are what the kernel was handed and gave back: the
// request line, every header and the body in each direction, exactly as framed
// on the connection. That is "bytes on the wire" at the HTTP layer; TCP/IP and
// TLS framing are below it and are not counted (localhost has no TLS).
//
// Requests on one transport are strictly sequential (a promise chain), for two
// reasons. The app never has two requests in flight from one device, so this is
// the behaviour being measured. And the per-request counts are deltas of
// per-socket counters, which are only attributable if one exchange owns the
// socket from request to the end of its response.

export class NetworkError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "NetworkError";
  }
}

/**
 * @param {object}   options
 * @param {string}   options.host
 * @param {number}   options.port
 * @param {number}   options.timeoutMs  per request, like the app's REQUEST_TIMEOUT_MS
 * @param {function} options.onExchange called with every completed or failed exchange
 */
export function createTransport({ host, port, timeoutMs, onExchange }) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  // Socket counter readings at the end of the previous exchange on that socket.
  const lastSeen = new WeakMap();
  let chain = Promise.resolve();

  function exchangeOnce({ method, path, headers, bodyText }) {
    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      const requestHeaders = { ...headers };
      if (bodyText !== undefined) {
        requestHeaders["Content-Type"] = "application/json";
        requestHeaders["Content-Length"] = Buffer.byteLength(bodyText);
      }

      let socket = null;
      const req = http.request({
        host,
        port,
        method,
        path,
        headers: requestHeaders,
        agent,
        timeout: timeoutMs,
      });

      const counted = () => {
        if (!socket) return { reqBytes: 0, resBytes: 0 };
        const previous = lastSeen.get(socket) ?? { written: 0, read: 0 };
        const now = { written: socket.bytesWritten, read: socket.bytesRead };
        lastSeen.set(socket, now);
        return { reqBytes: now.written - previous.written, resBytes: now.read - previous.read };
      };

      const fail = (error) => {
        const bytes = counted();
        const exchange = {
          method,
          path,
          route: path.split("?")[0],
          status: null,
          error: error.code ?? error.message,
          ...bytes,
          reqBodyBytes: bodyText === undefined ? 0 : Buffer.byteLength(bodyText),
          resBodyBytes: 0,
          startedAt,
          ms: performance.now() - startedAt,
        };
        onExchange?.(exchange);
        reject(new NetworkError(`${method} ${path}: ${error.message}`, { cause: error }));
      };

      req.on("socket", (s) => {
        socket = s;
      });
      req.on("timeout", () => {
        req.destroy(Object.assign(new Error("request timed out"), { code: "ETIMEDOUT" }));
      });
      req.on("error", fail);
      req.on("response", (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", fail);
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          const bytes = counted();
          const exchange = {
            method,
            path,
            route: path.split("?")[0],
            status: res.statusCode,
            ...bytes,
            reqBodyBytes: bodyText === undefined ? 0 : Buffer.byteLength(bodyText),
            resBodyBytes: body.length,
            startedAt,
            ms: performance.now() - startedAt,
            // Kept so gzip sizes can be computed AFTER the timed section
            // (lib/measure.js), and for the self-check, which rebuilds the
            // message from these and compares with the socket counts. All
            // underscored fields are dropped before anything is written out.
            _reqBody: bodyText,
            _resBody: body,
            _requestHead: req._header,
            _rawHeaders: res.rawHeaders,
            _statusMessage: res.statusMessage,
            _httpVersion: res.httpVersion,
          };
          onExchange?.(exchange);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            bodyText: body.toString("utf8"),
            body,
            exchange,
          });
        });
      });

      if (bodyText !== undefined) req.write(bodyText);
      req.end();
    });
  }

  return {
    send(request) {
      const run = chain.then(() => exchangeOnce(request));
      // The chain must survive a rejected exchange, or every later request on
      // this device would reject with the first one's error.
      chain = run.catch(() => {});
      return run;
    },
    close() {
      agent.destroy();
    },
  };
}
