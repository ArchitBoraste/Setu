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
    globIgnores: ["**/node_modules/**/*", REPORTING_CHUNK_GLOB],
    cleanupOutdatedCaches: true,

    // Deep links such as /records/123 load the cached shell offline, and the
    // React app takes over from there.
    navigateFallback: "/index.html",
    navigateFallbackDenylist: [API_ROUTE],

    runtimeCaching: [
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
      {
        // The reporting chunk kept out of the precache above. Code, not data,
        // so none of the /api reasoning applies. CacheFirst is safe because the
        // file name carries a hash of its content: a new build is a new URL,
        // never a changed file behind an old one. Capped so old releases'
        // chunks do not pile up (cleanupOutdatedCaches only cleans precache).
        //
        // Like the /api matcher, this function is written into sw.js as
        // source text and cannot use this file's constants.
        urlPattern: ({ url, sameOrigin }) =>
          sameOrigin && /^\/assets\/reporting-[^/]+\.(?:js|css)$/.test(url.pathname),
        handler: "CacheFirst",
        options: {
          cacheName: "setu-reporting",
          expiration: { maxEntries: 6, purgeOnQuotaError: true },
          plugins: [
            {
              // Keep only a real script or stylesheet. An SPA fallback answers
              // a missing chunk (an old shell after a deploy) with index.html
              // and 200, and so does a captive portal on public Wi-Fi. CacheFirst
              // would keep that page under the chunk's name and break the charts
              // on this device until the next deploy changes the name.
              cacheWillUpdate: async ({ request, response }) => {
                const type = response.headers.get("content-type") || "";
                const wanted = new URL(request.url).pathname.endsWith(".css")
                  ? "text/css"
                  : "javascript";
                return response.status === 200 && type.includes(wanted) ? response : null;
              },
            },
          ],
        },
      },
    ],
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
  plugins: [react(), pwa],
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