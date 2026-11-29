import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";
import dotenv from "dotenv";
import mysql from "mysql2/promise";
import { seedDemoData } from "../../server/db/demoData.js";
import { HOUSEHOLD_SURVEY_V1 } from "../../server/forms/householdSurveyV1.js";
import { BCRYPT_ROUNDS } from "../../server/utils/passwords.js";
import { BENCH_DB, SERVER_DIR } from "./config.js";

// The bench database: created from server/db/schema.sql, seeded by the app's
// own seed code, written to by the bench and nothing else, dropped at the end.
//
// SAFETY. The application's database is never named here. Connection details
// (host, user, password) come from server/.env, read with dotenv.parse into a
// local object — not into process.env, so they cannot leak into the bench
// server's environment and override the DB_NAME it is given. Every connection
// that writes names BENCH_DB explicitly, and every DROP re-checks the literal
// and refuses a database that does not carry the bench's own marker table.

const MARKER_TABLE = "bench_meta";

function envFile() {
  const file = path.join(SERVER_DIR, ".env");
  if (!fs.existsSync(file)) {
    throw new Error(`server/.env not found; the bench needs its DB_HOST, DB_USER and DB_PASSWORD`);
  }
  return dotenv.parse(fs.readFileSync(file));
}

export function appDatabaseName() {
  return envFile().DB_NAME ?? null;
}

function connectionOptions() {
  const env = envFile();
  if (!env.DB_HOST || !env.DB_USER) throw new Error("server/.env has no DB_HOST or DB_USER");
  return {
    host: env.DB_HOST,
    port: Number(env.DB_PORT) || 3306,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
  };
}

function assertBenchName(name) {
  if (name !== "setu_bench" || name !== BENCH_DB) {
    throw new Error(`refusing to touch database "${name}": the bench only ever uses setu_bench`);
  }
  const appDb = appDatabaseName();
  if (appDb && appDb === name) {
    throw new Error(`server/.env names "${appDb}" as the app database; the bench will not use it`);
  }
}

/** A connection with no default database, for CREATE and DROP only. */
async function serverConnection() {
  return mysql.createConnection({ ...connectionOptions(), multipleStatements: true });
}

/** A connection bound to the bench database. */
export async function benchConnection() {
  assertBenchName(BENCH_DB);
  return mysql.createConnection({
    ...connectionOptions(),
    database: BENCH_DB,
    multipleStatements: false,
  });
}

async function databaseExists(conn, name) {
  const [rows] = await conn.query(
    `SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?`,
    [name]
  );
  return rows.length > 0;
}

async function hasMarker(conn, name) {
  const [rows] = await conn.query(
    `SELECT TABLE_NAME AS name FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    [name, MARKER_TABLE]
  );
  return rows.length > 0;
}

/**
 * Drops the bench database. Only setu_bench, and only if it carries the marker
 * table this harness creates — a database someone else made under that name is
 * left alone and reported.
 */
export async function dropBenchDatabase() {
  assertBenchName(BENCH_DB);
  const conn = await serverConnection();
  try {
    if (!(await databaseExists(conn, BENCH_DB))) return false;
    if (!(await hasMarker(conn, BENCH_DB))) {
      throw new Error(
        `${BENCH_DB} exists but was not created by the bench (no ${MARKER_TABLE} table); drop it yourself if it is safe to`
      );
    }
    // Identifiers cannot be bound as ? parameters; the name is the checked constant.
    await conn.query(`DROP DATABASE \`${BENCH_DB}\``);
    return true;
  } finally {
    await conn.end();
  }
}

/**
 * Creates setu_bench from schema.sql (which includes every migration) and seeds
 * it with the app's own seed code, server/db/demoData.js.
 *
 * @returns {Promise<string[]>} what the seed said it did
 */
export async function createBenchDatabase({ runId }) {
  assertBenchName(BENCH_DB);
  const conn = await serverConnection();
  try {
    if (await databaseExists(conn, BENCH_DB)) {
      // Left behind by a run with --keep, or one that was killed. Ours, by the
      // marker, so it is replaced; dropBenchDatabase refuses it otherwise.
      await conn.end();
      await dropBenchDatabase();
      return createBenchDatabase({ runId });
    }
    await conn.query(
      `CREATE DATABASE \`${BENCH_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`
    );
    await conn.query(`USE \`${BENCH_DB}\``);
    // The marker first, so even a schema that fails halfway leaves a database
    // the next run recognises as its own and may drop.
    await conn.query(
      `CREATE TABLE ${MARKER_TABLE} (k VARCHAR(64) NOT NULL PRIMARY KEY, v TEXT NOT NULL)`
    );
    await conn.query(`INSERT INTO ${MARKER_TABLE} (k, v) VALUES (?, ?), (?, ?)`, [
      "created_by",
      "setu bench (bench/run.js)",
      "run_id",
      runId,
    ]);

    const schema = fs.readFileSync(path.join(SERVER_DIR, "db", "schema.sql"), "utf8");
    await conn.query(schema);

    // The seed exactly as `npm run seed` runs it: one transaction around
    // seedDemoData(). Only the connection differs, and it is bound to setu_bench.
    await conn.beginTransaction();
    try {
      const lines = await seedDemoData(conn);
      await conn.commit();
      return lines;
    } catch (error) {
      await conn.rollback();
      throw error;
    }
  } finally {
    await conn.end().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Fixtures
//
// Every experiment repetition gets an organisation of its own, with one area,
// the household survey published, and the people it needs. Nothing one
// repetition writes is visible to another — no record, no conflict, no cursor —
// so each measurement starts from the same empty state whatever ran before it.
//
// Accounts are inserted directly rather than through the admin API: the admin
// routes are not under measurement, and an admin login per fixture would add
// two bcrypt hashes to every repetition for nothing. Every account shares one
// password hash, made once per run at the app's BCRYPT_ROUNDS, so sign-in costs
// exactly what it costs for a real account.
// ---------------------------------------------------------------------------

export function createAccountFactory() {
  const password = `Bench-${crypto.randomBytes(12).toString("hex")}`;
  const hashPromise = bcrypt.hash(password, BCRYPT_ROUNDS);
  let nextPhone = 5_000_000_001;

  return {
    password,
    async createFixture(conn, { label, workers = 0, supervisors = 0 }) {
      const passwordHash = await hashPromise;
      const organizationId = crypto.randomUUID();
      const areaId = crypto.randomUUID();

      await conn.beginTransaction();
      try {
        await conn.query(`INSERT INTO organizations (id, name) VALUES (?, ?)`, [
          organizationId,
          `Bench ${label}`.slice(0, 200),
        ]);
        await conn.query(`INSERT INTO areas (id, organization_id, name) VALUES (?, ?, ?)`, [
          areaId,
          organizationId,
          "Bench village",
        ]);
        // The same definition and the same INSERT the seed's
        // ensureHouseholdSurveyV1() writes for the demo organisation.
        await conn.query(
          `INSERT INTO form_definitions
             (id, organization_id, form_type, version, title, fields, status, created_by,
              published_at)
           VALUES (?, ?, ?, ?, ?, CAST(? AS JSON), 'published', NULL, NOW(3))`,
          [
            crypto.randomUUID(),
            organizationId,
            HOUSEHOLD_SURVEY_V1.formType,
            HOUSEHOLD_SURVEY_V1.version,
            HOUSEHOLD_SURVEY_V1.title,
            JSON.stringify(HOUSEHOLD_SURVEY_V1.fields),
          ]
        );

        const people = [];
        const add = async (role, index) => {
          const person = {
            id: crypto.randomUUID(),
            role,
            phone: String(nextPhone++),
            password,
            fullName: `${role === "field_worker" ? "Worker" : "Supervisor"} ${index + 1}`,
          };
          await conn.query(
            `INSERT INTO users
               (id, organization_id, full_name, phone, password_hash, role, area_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              person.id,
              organizationId,
              person.fullName,
              person.phone,
              passwordHash,
              role,
              role === "field_worker" ? areaId : null,
            ]
          );
          people.push(person);
          return person;
        };

        const workerAccounts = [];
        for (let i = 0; i < workers; i += 1) workerAccounts.push(await add("field_worker", i));
        const supervisorAccounts = [];
        for (let i = 0; i < supervisors; i += 1) supervisorAccounts.push(await add("supervisor", i));

        await conn.commit();
        return { organizationId, areaId, workers: workerAccounts, supervisors: supervisorAccounts };
      } catch (error) {
        await conn.rollback();
        throw error;
      }
    },
  };
}

/** The server's copy of every record in one organisation: the ground truth the experiments compare devices to. */
export async function serverRecords(conn, organizationId) {
  const [rows] = await conn.query(
    `SELECT id, version, payload, device_id AS deviceId, area_id AS areaId,
            form_type AS formType, form_version AS formVersion,
            (deleted_at IS NOT NULL) AS deleted,
            DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updatedAt
       FROM records
      WHERE organization_id = ?`,
    [organizationId]
  );
  return new Map(rows.map((row) => [row.id, { ...row, deleted: row.deleted === 1 }]));
}

export async function serverConflicts(conn, organizationId) {
  const [rows] = await conn.query(
    `SELECT id, record_id AS recordId, submitted_by AS submittedBy, device_id AS deviceId,
            base_version AS baseVersion, server_version AS serverVersion, payload,
            submitted_deleted AS submittedDeleted, status
       FROM record_conflicts
      WHERE organization_id = ?`,
    [organizationId]
  );
  return rows;
}
