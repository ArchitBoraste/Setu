// A stand-in for the browser's Cache Storage (globalThis.caches), enough for
// maps/packCache.js and maps/packStore.js: open, put, match, delete, keys,
// and caches.delete. Bodies are kept as bytes, so a test can search every
// stored byte (client/test/atRest.test.js).

const ORIGIN = "https://setu.invalid";

const keyOf = (request) => new URL(typeof request === "string" ? request : request.url, ORIGIN).href;

class FakeCache {
  constructor({ failPut } = {}) {
    this.entries = new Map();
    this.failPut = failPut;
  }

  async put(request, response) {
    if (this.failPut) {
      const error = this.failPut(keyOf(request));
      if (error) throw error;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    this.entries.set(keyOf(request), { bytes, headers: [...response.headers] });
  }

  async match(request) {
    const entry = this.entries.get(keyOf(request));
    return entry ? new Response(entry.bytes.slice(), { headers: entry.headers }) : undefined;
  }

  async delete(request) {
    return this.entries.delete(keyOf(request));
  }

  async keys() {
    return [...this.entries.keys()].map((href) => new Request(href));
  }
}

export function createFakeCaches(options = {}) {
  const caches = new Map();
  return {
    caches,
    async open(name) {
      if (!caches.has(name)) caches.set(name, new FakeCache(options));
      return caches.get(name);
    },
    async delete(name) {
      return caches.delete(name);
    },
    async has(name) {
      return caches.has(name);
    },
    /** Every stored body and URL, for searching. */
    everything() {
      const parts = [];
      for (const [name, cache] of caches) {
        for (const [href, { bytes }] of cache.entries) parts.push({ name, href, bytes });
      }
      return parts;
    },
  };
}

/** A fake `scope` for packStore/packCache: caches, and navigator.storage. */
export function fakeScope({ quota = 1e9, usage = 0, persisted = false, persist = true, failPut } = {}) {
  const caches = createFakeCaches({ failPut });
  return {
    caches,
    navigator: {
      storage: {
        estimate: async () => ({ quota, usage }),
        persisted: async () => persisted,
        persist: async () => persist,
      },
    },
  };
}
