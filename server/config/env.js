import "dotenv/config";
import { DEFAULT_APP_TIMEZONE, isValidTimeZone } from "../utils/zonedTime.js";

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
};
