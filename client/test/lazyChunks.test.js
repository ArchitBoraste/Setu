import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Code only supervisors and admins use (and the map, scanner and household card,
// which everyone uses now and then) is loaded with React.lazy, so it stays
// out of the app shell every field worker downloads and the service worker
// precaches (vite.config.js). One static import from anywhere else would
// quietly pull it back into that shell, and nothing would fail. This test is
// what fails.

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

// Each group may import its own files statically; everything else reaches them
// only through import(). The charts are a group inside the dashboard's: they
// load only from the dashboard, so they may use its modules, but the dashboard
// may not pull Chart.js into its own chunk.
const inFolder = (folder) => (file) => file.startsWith(`${folder}/`);
const oneOf = (...files) => (file) => files.includes(file);

const LAZY_GROUPS = [
  { name: "dashboard", owns: inFolder("dashboard"), packages: [] },
  {
    name: "reporting charts",
    owns: inFolder("dashboard/reporting"),
    packages: ["chart.js", "react-chartjs-2"],
  },
  {
    name: "review queue",
    owns: oneOf("reviews/ReviewQueueScreen.jsx", "reviews/reviewService.js"),
    packages: [],
  },
  {
    name: "duplicate queue",
    owns: oneOf("duplicates/DuplicateQueueScreen.jsx", "duplicates/duplicateService.js"),
    packages: [],
  },
  { name: "conflict review", owns: inFolder("conflicts"), packages: [] },
  { name: "admin", owns: inFolder("admin"), packages: [] },
  // Every role uses these, but not on every screen: the map, the scanner and
  // the household card load on first use, and a field worker's phone warms
  // them after an online sign-in (scan/warmFieldChunks.js), so they open
  // offline later. packCache.js is the shell's small door into the map's
  // storage (Remove account, area names on a card), so the shell may use it.
  {
    name: "field screens",
    owns: (file) =>
      (inFolder("maps")(file) && file !== "maps/packCache.js") ||
      oneOf("scan/ScanScreen.jsx", "scan/qrDecoder.js", "scan/cameraRules.js", "records/HouseholdCard.jsx")(file),
    packages: ["leaflet", "protomaps-leaflet", "pmtiles", "qr"],
  },
];

// `import x from "y"`, `import "y"` and `export ... from "y"`, across lines.
// import("y") is not matched: that is the lazy way in.
const STATIC_IMPORT = /\b(?:import|export)\s+(?:[^"'();]*?\s+from\s+)?["']([^"']+)["']/g;

function sourceFiles() {
  return readdirSync(SRC, { recursive: true })
    .map((file) => file.split("\\").join("/"))
    .filter((file) => /\.jsx?$/.test(file));
}

function staticImports(file) {
  const text = readFileSync(join(SRC, file), "utf8");
  return [...text.matchAll(STATIC_IMPORT)].map(([, spec]) =>
    spec.startsWith(".")
      ? relative(SRC, resolve(SRC, dirname(file), spec)).split("\\").join("/")
      : spec
  );
}

describe("supervisor-only code stays in its lazy chunk", () => {
  const files = sourceFiles();

  test("finds the source and the lazy files it guards", () => {
    assert.ok(files.includes("App.jsx"));
    for (const group of LAZY_GROUPS) {
      assert.ok(files.some(group.owns), `no files found for ${group.name}`);
    }
  });

  for (const group of LAZY_GROUPS) {
    test(`nothing outside the ${group.name} imports it statically`, () => {
      const offenders = [];
      for (const file of files.filter((f) => !group.owns(f))) {
        for (const target of staticImports(file)) {
          if (group.owns(target) || group.packages.some((p) => target === p || target.startsWith(`${p}/`))) {
            offenders.push(`${file} -> ${target}`);
          }
        }
      }
      assert.deepEqual(offenders, []);
    });
  }
});
