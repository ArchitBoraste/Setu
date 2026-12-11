import "dotenv/config";
import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import { ATTACHMENT_LIMITS } from "../attachments/attachmentRules.js";
import {
  DEFAULT_ANALYTICS_UTC_OFFSET,
  DEFAULT_APP_TIMEZONE,
  formatUtcOffset,
  isValidTimeZone,
  isoInZone,
  parseUtcOffset,
} from "../utils/zonedTime.js";
import { developmentMasterKey, parseMasterKey } from "../auth/recoveryKeys.js";
import { isValidVapidSubject, parseVapidKeys } from "../push/webPushCrypto.js";
import { PUSH_RULES } from "../push/pushRules.js";

// fail at boot if something is missing, instead of getting undefined at runtime
const required = ["DB_HOST", "DB_USER", "DB_NAME", "JWT_SECRET"];
const missing = required.filter((key) => !process.env[key]);

if (missing.length > 0) {
  console.error(`Missing environment variables: ${missing.join(", ")}`);
  process.exit(1);
}

// The zone the dashboard counts "today" in, and the export dates its file and
// timestamps in (see utils/zonedTime.js). Checked here for the same reason as
// the variables above: a typo like "Asia/Kolkatta" would otherwise surface as a
// RangeError on a supervisor's first click, not at boot where it was made.
const appTimeZone = process.env.APP_TIMEZONE?.trim() || DEFAULT_APP_TIMEZONE;

if (!isValidTimeZone(appTimeZone)) {
  console.error(`APP_TIMEZONE is not a time zone this Node knows: "${appTimeZone}"`);
  process.exit(1);
}

// The offset the analytics charts count days in, inside MySQL, where a named
// zone needs time zone tables a Windows install does not have (see
// utils/zonedTime.js). Refused at boot for the same reason as APP_TIMEZONE.
const analyticsUtcOffsetText = process.env.ANALYTICS_UTC_OFFSET?.trim() || DEFAULT_ANALYTICS_UTC_OFFSET;
const analyticsUtcOffsetMinutes = parseUtcOffset(analyticsUtcOffsetText);

if (analyticsUtcOffsetMinutes === null) {
  console.error(`ANALYTICS_UTC_OFFSET must be written like +05:30, got "${analyticsUtcOffsetText}"`);
  process.exit(1);
}

// Two settings that should name the same clock. If they part, the charts file
// a record under one day while visits due count "today" as another. A warning,
// not a refusal: a zone with daylight saving disagrees with any fixed offset
// for half the year, and that is a choice an operator may make knowingly.
const appZoneOffsetNow = isoInZone(Date.now(), appTimeZone).slice(-6);
if (appZoneOffsetNow !== formatUtcOffset(analyticsUtcOffsetMinutes)) {
  console.warn(
    `[config] ANALYTICS_UTC_OFFSET ${formatUtcOffset(analyticsUtcOffsetMinutes)} differs from ` +
      `APP_TIMEZONE ${appTimeZone} (${appZoneOffsetNow} now): chart days and "today" will disagree.`
  );
}

// The key every user's recovery key is stored under (see auth/recoveryKeys.js).
// Refused at boot in production when missing, and anywhere when malformed: a
// server that came up without it would hand out recovery keys it can never
// read again, and phones reset under it could not get their data back.
const isProduction = process.env.NODE_ENV === "production";
const recoveryMasterKeyText = process.env.RECOVERY_MASTER_KEY?.trim() || "";
let recoveryMasterKey = null;

if (recoveryMasterKeyText) {
  recoveryMasterKey = parseMasterKey(recoveryMasterKeyText);
  if (!recoveryMasterKey) {
    console.error("RECOVERY_MASTER_KEY must be 32 bytes, written as base64 (44 characters) or 64 hex digits");
    process.exit(1);
  }
} else if (isProduction) {
  console.error("Missing environment variables: RECOVERY_MASTER_KEY");
  process.exit(1);
} else {
  recoveryMasterKey = developmentMasterKey(process.env.JWT_SECRET);
  console.warn(
    "[config] RECOVERY_MASTER_KEY is not set; using a development key derived from JWT_SECRET. " +
      "Changing JWT_SECRET will make every stored recovery key unreadable."
  );
}

// Where photo files are kept (attachments/attachmentStore.js). Outside the
// database on purpose: MySQL would carry every photo in every backup and every
// replication stream. Relative paths are read from the server folder, so the
// default lands in server/data/attachments whatever the working directory.
const attachmentDir = path.resolve(
  fileURLToPath(new URL("..", import.meta.url)),
  process.env.ATTACHMENT_DIR?.trim() || "data/attachments"
);

// Where offline map packs are kept (maps/mapPackStore.js): one PMTiles file
// per area, <area id>.pmtiles, placed there by an admin with
// scripts/build-map-pack.ps1. Public map data, no household data, but too big
// for MySQL. Relative paths are read from the server folder, like photos.
const mapPackDir = path.resolve(
  fileURLToPath(new URL("..", import.meta.url)),
  process.env.MAP_PACK_DIR?.trim() || "data/maps"
);

function positiveNumber(name, fallback) {
  const text = process.env[name]?.trim();
  if (!text) return fallback;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) {
    console.error(`${name} must be a positive number, got "${text}"`);
    process.exit(1);
  }
  return value;
}

const MIB = 1024 * 1024;
const attachmentLimits = {
  ...ATTACHMENT_LIMITS,
  maxFullBytes: Math.round(positiveNumber("ATTACHMENT_MAX_BYTES", ATTACHMENT_LIMITS.maxFullBytes)),
  dailyBytesPerUser: Math.round(
    positiveNumber("ATTACHMENT_DAILY_MB_PER_USER", ATTACHMENT_LIMITS.dailyBytesPerUser / MIB) * MIB
  ),
};

// The key photo reveal grants are signed with (attachments/revealGrants.js).
// Derived from JWT_SECRET with its own label, so a grant is never a token and
// a token is never a grant.
const attachmentGrantKey = crypto
  .createHmac("sha256", process.env.JWT_SECRET)
  .update("setu/v1/photo-reveal-grant-key")
  .digest();

// Web Push (push/pushService.js). All three VAPID values, or push is off and
// the app works as before: the opt-in says "not available on this server".
// Set but malformed is an error at boot, like every other value here, because
// a bad pair would sign tokens every push service rejects, silently.
const vapidNames = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"];
const vapidValues = vapidNames.map((name) => process.env[name]?.trim() || "");
let push = { enabled: false, vapid: null, subject: null };
if (vapidValues.every(Boolean)) {
  const [publicKey, privateKey, subject] = vapidValues;
  const parsed = parseVapidKeys({ publicKey, privateKey });
  if (parsed.error) {
    console.error(parsed.error + " Generate a pair with: npm run push:keys --workspace server");
    process.exit(1);
  }
  if (!isValidVapidSubject(subject)) {
    console.error('VAPID_SUBJECT must be "mailto:someone@example.org" or an https:// URL.');
    process.exit(1);
  }
  push = { enabled: true, vapid: parsed.value, subject: subject.trim() };
} else if (vapidValues.some(Boolean)) {
  console.warn(
    `[push] ${vapidNames.filter((_, i) => !vapidValues[i]).join(", ")} not set: push notifications are off.`
  );
}

export const config = {
  port: Number(process.env.PORT) || 5000,
  db: {
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  },
  jwt: {
    secret: process.env.JWT_SECRET,
    accessTtl: process.env.ACCESS_TOKEN_TTL || "15m",
    refreshDays: Number(process.env.REFRESH_TOKEN_DAYS) || 30,
  },
  appTimeZone,
  analyticsUtcOffsetMinutes,
  recoveryMasterKey,
  attachments: {
    dir: attachmentDir,
    limits: Object.freeze(attachmentLimits),
    grantKey: attachmentGrantKey,
  },
  maps: {
    dir: mapPackDir,
  },
  push: {
    ...push,
    rules: Object.freeze({
      ...PUSH_RULES,
      coalesceMs: Math.round(positiveNumber("PUSH_COALESCE_SECONDS", PUSH_RULES.coalesceMs / 1000) * 1000),
      staleSyncDays: Math.round(positiveNumber("PUSH_STALE_SYNC_DAYS", PUSH_RULES.staleSyncDays)),
    }),
  },
};
