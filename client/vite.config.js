import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

const THEME_COLOR = "#0f766e";
const BACKGROUND_COLOR = "#ffffff";

// Everything the built app shell needs to boot with no network at all.
const PRECACHE_GLOB = "**/*.{js,css,html,svg,png,woff2}";

// ...except the dashboard's charts and printable report. Chart.js and the
// report are one lazily loaded chunk (src/dashboard/reporting/reporting.jsx,
// emitted as assets/reporting-<hash>.js and .css), used only by supervisors
// and admins, and only online: the dashboard refuses to draw offline anyway.
// Precached, every field worker's phone would download and store it on every
// release for nothing. It is runtime-cached instead (below), so a supervisor
// fetches it once per release.
const REPORTING_CHUNK_GLOB = "**/reporting-*.{js,css}";

// ...and every screen drawn only for supervisors or admins, for the same
// reason: none is any use to a field worker, and all are online-only by
// design. React.lazy in src/App.jsx makes each its own chunk, named after its
// file.
//
// Only chunks named after a lazy SCREEN are listed. When several lazy screens
// share a module the shell does not use, the bundler splits it into a chunk
// named after that module (useFormCatalog-*.js, under 1 kB), which stays in the
// precache. Listing such a name is unsafe: the day the shell imports that
// module too, the chunk of that name is one the shell needs to start offline.
const SUPERVISOR_SCREENS = [
  "DashboardScreen",
  "ReviewQueueScreen",
  "DuplicateQueueScreen",
  "ConflictReviewScreen",
  "AdminScreen",
  "AccessLogScreen",
];
const SCREEN_CHUNKS_GLOB = `**/{${SUPERVISOR_SCREENS.join(",")}}-*.{js,css}`;

// ...and the field tools every role has but nobody needs to start the app:
// the map (Leaflet, the Protomaps renderer and pmtiles, about 80 KB gzipped),
// the QR scanner, the printable household card (with qr's encoder) and the
// fallback QR decoder for browsers without a native one. Kept out so the
// precache, which every phone downloads on every release, does not grow by
// ~100 KB for screens many workers open rarely.
//
// Unlike the supervisor screens these are used offline, so each is fetched
// while the server is reachable: the scanner, the card and (only where the
// browser has no BarcodeDetector) the decoder in the background after an
// online sign-in or unlock (src/scan/warmFieldChunks.js); the map the first
// time it is opened online, which the Map screen says.
const FIELD_SCREENS = ["MapScreen", "ScanScreen", "HouseholdCard", "qrDecoder", "qrCodec"];
const FIELD_CHUNKS_GLOB = `**/{${FIELD_SCREENS.join(",")}}-*.{js,css}`;

// qr's encoder module is imported by the card and, for its tables, by qr's
// decoder: shared by two lazy chunks, the bundler would split it into a chunk
// named after the package (qr-*.js), which the precache glob would pick up.
// It is given a name of ours instead, qrCodec, so it is one of the family
// above; checkLazyChunks() fails the build if the shell ever imports it. Only
// the encoder module: the decoder stays in qrDecoder-*.js, which phones with
// a native BarcodeDetector never fetch.
const CODE_SPLITTING = {
  groups: [{ name: "qrCodec", test: /node_modules[\\/]qr[\\/]index\.js$/ }],
};

// Which requests the runtime caches below answer. Workbox writes these
// functions into sw.js as source text, so they cannot use this file's
// constants and each lists its names again; checkLazyChunks() fails the build
// if one stops matching its chunks.
const REPORTING_CHUNK_URL = ({ url, sameOrigin }) =>
  sameOrigin && /^\/assets\/reporting-[^/]+\.(?:js|css)$/.test(url.pathname);
const SCREEN_CHUNK_URL = ({ url, sameOrigin }) =>
  sameOrigin &&
  /^\/assets\/(?:DashboardScreen|ReviewQueueScreen|DuplicateQueueScreen|ConflictReviewScreen|AdminScreen|AccessLogScreen)-[^/]+\.(?:js|css)$/.test(
    url.pathname
  );
const FIELD_CHUNK_URL = ({ url, sameOrigin }) =>
  sameOrigin &&
  /^\/assets\/(?:MapScreen|ScanScreen|HouseholdCard|qrDecoder|qrCodec)-[^/]+\.(?:js|css)$/.test(url.pathname);

// The runtime cache for chunks kept out of the precache, keeping only a real
// script or stylesheet. An SPA fallback answers a missing chunk (an old shell
// after a deploy) with index.html and 200, and so does a captive portal on
// public Wi-Fi. CacheFirst would keep that page under the chunk's name and
// break the screen on this device until the next deploy changes the name.
//
// Like the URL patterns, this function is written into sw.js as source text;
// the object itself is shared by both rules below.
const SCRIPT_OR_STYLESHEET_ONLY = {
  cacheWillUpdate: async ({ request, response }) => {
    const type = response.headers.get("content-type") || "";
    const wanted = new URL(request.url).pathname.endsWith(".css") ? "text/css" : "javascript";
    return response.status === 200 && type.includes(wanted) ? response : null;
  },
};

// Code, not data, so none of the /api reasoning applies. CacheFirst is safe
// because the file name carries a hash of its content: a new build is a new
// URL, never a changed file behind an old one. Capped so old releases' chunks
// do not pile up (cleanupOutdatedCaches only cleans precache), at about three
// releases' worth: a cap below one release's files would evict a screen this
// release still uses, and it would then fail to open offline.
function lazyChunkCache(cacheName, urlPattern, filesPerRelease) {
  return {
    urlPattern,
    handler: "CacheFirst",
    options: {
      cacheName,
      expiration: { maxEntries: filesPerRelease * 3, purgeOnQuotaError: true },
      plugins: [SCRIPT_OR_STYLESHEET_ONLY],
    },
  };
}

const LAZY_CHUNK_FAMILIES = [
  { names: ["reporting"], urlPattern: REPORTING_CHUNK_URL },
  { names: SUPERVISOR_SCREENS, urlPattern: SCREEN_CHUNK_URL },
  { names: FIELD_SCREENS, urlPattern: FIELD_CHUNK_URL },
];

// Fails the build when the names above and the bundle disagree. Each mistake
// would otherwise show only offline, in the field:
//   - a chunk the app shell imports, by any path, carries a lazy name: the
//     precache leaves out a file the app needs to start offline;
//   - a lazy chunk its runtime pattern does not match: it is never cached, and
//     the screen fails to open offline;
//   - a listed name with no chunk (a file renamed, or imported statically):
//     its code is quietly back in the precache.
function checkLazyChunks() {
  const familyOf = (fileName) =>
    LAZY_CHUNK_FAMILIES.find((family) =>
      family.names.some((name) => fileName.startsWith(`assets/${name}-`))
    );

  return {
    name: "setu-check-lazy-chunks",
    apply: "build",
    generateBundle(_, bundle) {
      const files = Object.values(bundle);
      const chunks = new Map(
        files.filter((file) => file.type === "chunk").map((chunk) => [chunk.fileName, chunk])
      );

      // Every chunk reachable from an entry through static imports.
      const shell = new Set();
      const visit = (fileName) => {
        if (shell.has(fileName)) return;
        shell.add(fileName);
        for (const next of chunks.get(fileName)?.imports ?? []) visit(next);
      };
      for (const chunk of chunks.values()) if (chunk.isEntry) visit(chunk.fileName);

      for (const fileName of shell) {
        if (familyOf(fileName)) {
          this.error(`${fileName} is imported by the app shell but left out of the precache.`);
        }
      }
      for (const { fileName } of files) {
        const family = familyOf(fileName);
        const url = new URL(`/${fileName}`, "https://setu.invalid");
        if (family && !family.urlPattern({ url, sameOrigin: true })) {
          this.error(`${fileName} is left out of the precache but no runtime cache matches it.`);
        }
      }
      for (const name of LAZY_CHUNK_FAMILIES.flatMap((family) => family.names)) {
        if (!files.some(({ fileName }) => fileName.startsWith(`assets/${name}-`))) {
          this.error(`No chunk named ${name}-*: renamed, or imported statically somewhere?`);
        }
      }
    },
  };
}

// Navigations under /api/ must never be answered with index.html.
const API_ROUTE = /^\/api\//;

const manifest = {
  name: "Setu",
  short_name: "Setu",
  description: "Offline-first field data collection",
  id: "/",
  start_url: "/",
  scope: "/",
  display: "standalone",
  theme_color: THEME_COLOR,
  background_color: BACKGROUND_COLOR,
  icons: [
    { src: "pwa-192x192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "pwa-512x512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    {
      src: "maskable-icon-512x512.png",
      sizes: "512x512",
      type: "image/png",
      purpose: "maskable",
    },
  ],
};

// The service worker's runtime routes, in the order Workbox tries them.
// Exported for client/test/serviceWorkerRoutes.test.js, which holds that no
// /api request, photos (/api/attachments/*) included, is answered from or
// written to a cache: a photo there would be plaintext on disk.
export const RUNTIME_CACHING = [
  {
    // /api is NetworkOnly on purpose. Do not "optimise" this into a cache.
    // Dexie is the offline data layer, and the HTTP cache must not become a
    // second one: a cached response would be another copy of server data
    // that can quietly disagree with IndexedDB and with the server. It would
    // also keep tokens, hashes and other users' data on disk outside the
    // stores removeAccountFromDevice() wipes. When the network is down, API
    // calls must fail with a TypeError so apiFetch reports a NetworkError
    // and the app falls back to Dexie.
    //
    // Workbox writes this function into sw.js as source text, so it cannot
    // use variables from this file. Workbox routes only match GET by
    // default. POST/PUT/DELETE (login, logout, future sync pushes) are never
    // intercepted, and the Cache API cannot store them anyway.
    urlPattern: ({ url }) => url.pathname.startsWith("/api/"),
    handler: "NetworkOnly",
  },
  // The chunks kept out of the precache above, one cache per family, so
  // the charts keep the cache name supervisors' phones already hold. The
  // charts are one script and one stylesheet; each screen is one script.
  lazyChunkCache("setu-reporting", REPORTING_CHUNK_URL, 2),
  lazyChunkCache("setu-screens", SCREEN_CHUNK_URL, SUPERVISOR_SCREENS.length),
  // Two files for the map and the card (script and stylesheet), one each for
  // the scanner, the decoder and the shared encoder.
  lazyChunkCache("setu-field-screens", FIELD_CHUNK_URL, 7),
];

const pwa = VitePWA({
  // "prompt", not "autoUpdate". autoUpdate activates a new service worker and
  // reloads every open tab as soon as it downloads, which would wipe a form a
  // field worker is halfway through. With "prompt" the new version waits until
  // the user chooses to reload (see components/UpdatePrompt.jsx).
  registerType: "prompt",

  // UpdatePrompt registers the worker itself through virtual:pwa-register/react.
  injectRegister: false,

  manifest,
  // PRECACHE_GLOB already picks up the icon PNGs; including them again only
  // duplicates entries in the precache list.
  includeManifestIcons: false,

  workbox: {
    globPatterns: [PRECACHE_GLOB],
    // Replaces workbox's default ignore list, so its one entry is kept.
    // generateSW adds sw.js and its own runtime file to this list itself.
    globIgnores: [
      "**/node_modules/**/*",
      REPORTING_CHUNK_GLOB,
      SCREEN_CHUNKS_GLOB,
      FIELD_CHUNKS_GLOB,
    ],
    cleanupOutdatedCaches: true,

    // Deep links such as /records/123 load the cached shell offline, and the
    // React app takes over from there.
    navigateFallback: "/index.html",
    navigateFallbackDenylist: [API_ROUTE],

    runtimeCaching: RUNTIME_CACHING,

    // The Web Push handlers (public/push-sw.js): show a notice, and open the
    // app at a screen when it is tapped. A classic script, as the generated
    // worker is. It never fetches and never caches; /api stays NetworkOnly
    // above. Tested in client/test/pushSw.test.js.
    importScripts: ["push-sw.js"],
  },

  devOptions: {
    // Registers the service worker under `npm run dev` too, so registration and
    // the update prompt can be checked without a build. Dev only: this option
    // is ignored by `vite build`, and the dev worker precaches only index.html
    // because there is no build output yet. A real offline test still needs
    // `vite build` + `vite preview`.
    enabled: true,
    navigateFallback: "index.html",
    type: "module",
  },
});

//this tells vite: if react code tries to fetch url starting with '/api' ex '/api/health'....intercept it and forward it to the
//target : "http://localhost:5000" ie the express backend

//changeOrigin: true: This rewrites the request headers so that the Express server thinks the request originated from its own
// port (5000) rather than the React port (5173). It's a standard practice to prevent backends from rejecting the request.
const API_PROXY = {
  "/api": {
    target: "http://127.0.0.1:5000",
    changeOrigin: true,
  },
};

export default defineConfig({
  plugins: [react(), pwa, checkLazyChunks()],
  build: {
    rolldownOptions: {
      output: { codeSplitting: CODE_SPLITTING },
    },
  },
  server: {
    port: 5173,
    // Fail instead of drifting to 5174 when something else holds 5173: a
    // silently moved port is a different origin, with its own empty IndexedDB
    // and a CORS origin the server does not expect.
    strictPort: true,
    proxy: API_PROXY,
  },
  // Named explicitly although Vite would fall back to server.proxy. The offline
  // demo has to run on the production build (`vite preview`), because only the
  // build precaches the whole app shell, and a preview that stopped proxying
  // /api would make every sync look like "offline" for the wrong reason.
  preview: {
    // IPv4 on purpose. "localhost" resolves to [::1] on this machine, and the
    // Cloudflare tunnel (cloudflared --url http://127.0.0.1:4173) connects over
    // IPv4 only, so it would find nothing listening.
    host: "127.0.0.1",
    // The tunnel points at this exact port; a preview that moved to 4174 would
    // leave phones on a tunnel to nothing.
    port: 4173,
    strictPort: true,
    // Vite rejects requests whose Host header it does not recognise (protection
    // against DNS rebinding). cloudflared forwards the public Host, e.g.
    // <random>.trycloudflare.com, which changes on every tunnel start, so allow
    // the whole domain. localhost and IP addresses are always allowed.
    allowedHosts: [".trycloudflare.com"],
    proxy: API_PROXY,
  },
});