import crypto from "crypto";
import { pool } from "./index.js";
import { planPublish, validatePayload } from "../forms/formRules.js";
import { RESERVED_PREFIX } from "../devices/shortCodeRules.js";

// `npm run demo:households`: a few Wadgaon households with locations and
// follow-up dates, so the Map screen has something to show in the demo.
//
// OPT-IN, and separate from `npm run seed` on purpose: the demo usually starts
// from an empty list, and a worker captures households live. Run this after a
// seed or a demo:reset when the map is what is being shown.
//
// What it does, in one transaction:
//   1. If the latest published household_survey has no location question,
//      publishes the next version with one ("householdLocation") and a
//      follow-up date ("nextVisit"), through planPublish, the same rules the
//      admin panel's Publish applies. A draft in the way is reported, not
//      touched.
//   2. Inserts eight households in Wadgaon, captured by Field Worker A, inside
//      the demo map box (Wadgaon Budruk and VIT Bibwewadi, Pune), with visits
//      overdue, due today, in the next 7 days and not due, and two rough fixes.
//
// IDEMPOTENT: households have fixed ids and are inserted only if missing. They
// are numbered under ZZZZ, the prefix reserved for records the server numbered
// (migration 010), after the organisation's highest ZZZZ number. The device id
// is the nil UUID, as for every server write, so every phone pulls them.
//
// Refuses to run with NODE_ENV=production, like demo:reset.

const ORG_NAME = "Demo Health Organisation";
const AREA_NAME = "Wadgaon";
const WORKER_PHONE = "8888888888";
const FORM_TYPE = "household_survey";
const NIL_DEVICE = "00000000-0000-0000-0000-000000000000";

const LOCATION_FIELD = { key: "householdLocation", label: "Household location", type: "location", required: false };
const FOLLOW_UP_FIELD = { key: "nextVisit", label: "Next visit", type: "date", required: false };

// Inside west 73.80, south 18.44, east 73.88, north 18.49. Made-up households
// at made-up points: lanes of Wadgaon Budruk and around VIT Bibwewadi.
// dueInDays null: no follow-up date.
const HOUSEHOLDS = [
  { id: "d3e0a001-0000-4000-8000-000000000001", name: "Sunita Patil", lat: 18.4642, lng: 73.8213, accuracyM: 8, dueInDays: -3 },
  { id: "d3e0a001-0000-4000-8000-000000000002", name: "Rajesh Jadhav", lat: 18.4627, lng: 73.8241, accuracyM: 12, dueInDays: 0 },
  { id: "d3e0a001-0000-4000-8000-000000000003", name: "Meena Shinde", lat: 18.4661, lng: 73.8189, accuracyM: 45, dueInDays: 2 },
  { id: "d3e0a001-0000-4000-8000-000000000004", name: "Anil Kamble", lat: 18.4598, lng: 73.8262, accuracyM: 6, dueInDays: 6 },
  { id: "d3e0a001-0000-4000-8000-000000000005", name: "Kavita Pawar", lat: 18.4683, lng: 73.8297, accuracyM: 150, dueInDays: null },
  { id: "d3e0a001-0000-4000-8000-000000000006", name: "Santosh Gaikwad", lat: 18.4751, lng: 73.8592, accuracyM: 10, dueInDays: -1 },
  { id: "d3e0a001-0000-4000-8000-000000000007", name: "Lata More", lat: 18.4768, lng: 73.8617, accuracyM: 25, dueInDays: 4 },
  { id: "d3e0a001-0000-4000-8000-000000000008", name: "Ganesh Kulkarni", lat: 18.4739, lng: 73.8579, accuracyM: 9, dueInDays: 20 },
];

/** "YYYY-MM-DD" in APP_TIMEZONE, `days` from today. */
function dateIn(days, timeZone) {
  const shifted = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    shifted
  );
}

function parseFields(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}

async function ensureVersionWithLocation(conn, organizationId, log) {
  const [published] = await conn.query(
    `SELECT version, title, fields, follow_up_field AS followUpField,
            match_name_field AS matchNameField, match_phone_field AS matchPhoneField,
            match_location_field AS matchLocationField,
            requires_consent AS requiresConsent, consent_statement AS consentStatement
       FROM form_definitions
      WHERE organization_id = ? AND form_type = ? AND status = 'published'
      ORDER BY version ASC
        FOR UPDATE`,
    [organizationId, FORM_TYPE]
  );
  if (published.length === 0) throw new Error(`No published ${FORM_TYPE}. Run npm run seed first.`);
  for (const row of published) row.fields = parseFields(row.fields);
  const latest = published[published.length - 1];

  const location = latest.fields.find((field) => field.type === "location");
  if (location && latest.followUpField) {
    return {
      version: latest.version,
      fields: latest.fields,
      locationKey: location.key,
      followUpKey: latest.followUpField,
      requiresConsent: latest.requiresConsent === 1,
    };
  }

  const [[draft]] = await conn.query(
    `SELECT version FROM form_definitions WHERE organization_id = ? AND form_type = ? AND status = 'draft'`,
    [organizationId, FORM_TYPE]
  );
  if (draft) {
    throw new Error(
      `A draft of ${FORM_TYPE} (version ${draft.version}) is open in the admin panel. ` +
        "Publish or discard it first, or add a location question and a follow-up date to it yourself."
    );
  }

  const fields = [...latest.fields];
  if (!location) fields.push(LOCATION_FIELD);
  if (!latest.followUpField && !fields.some((field) => field.key === FOLLOW_UP_FIELD.key)) fields.push(FOLLOW_UP_FIELD);
  const followUpField = latest.followUpField ?? FOLLOW_UP_FIELD.key;

  const plan = planPublish({
    draft: {
      title: latest.title,
      fields,
      followUpField,
      matchFields: {
        name: latest.matchNameField,
        phone: latest.matchPhoneField,
        location: latest.matchLocationField,
      },
      consent: { required: latest.requiresConsent === 1, statement: latest.consentStatement },
    },
    published,
  });
  if (plan.error) {
    throw new Error(`Could not publish a version with a location question: ${plan.error.message}`);
  }

  const { value } = plan;
  await conn.query(
    `INSERT INTO form_definitions
       (id, organization_id, form_type, version, title, fields, follow_up_field,
        match_name_field, match_phone_field, match_location_field,
        requires_consent, consent_statement, status, created_by, published_at)
     VALUES (?, ?, ?, ?, ?, CAST(? AS JSON), ?, ?, ?, ?, ?, ?, 'published', NULL, NOW(3))`,
    [
      crypto.randomUUID(),
      organizationId,
      FORM_TYPE,
      value.version,
      value.title,
      JSON.stringify(value.fields),
      value.followUpField,
      value.matchFields.name,
      value.matchFields.phone,
      value.matchFields.location,
      value.consent.required ? 1 : 0,
      value.consent.statement,
    ]
  );
  log(`Published ${FORM_TYPE} version ${value.version} with a location question and a follow-up date.`);
  const locationKey = value.fields.find((field) => field.type === "location").key;
  return {
    version: value.version,
    fields: value.fields,
    locationKey,
    followUpKey: value.followUpField,
    requiresConsent: value.consent.required,
  };
}

async function nextServerCounter(conn, organizationId) {
  const [[row]] = await conn.query(
    `SELECT MAX(CAST(SUBSTRING(short_code, 6) AS UNSIGNED)) AS highest
       FROM records
      WHERE organization_id = ? AND short_code LIKE 'ZZZZ-%'`,
    [organizationId]
  );
  return Number(row?.highest ?? 0) + 1;
}

async function main() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("demo:households refuses to run with NODE_ENV=production.");
  }
  const timeZone = process.env.APP_TIMEZONE?.trim() || "Asia/Kolkata";
  const lines = [];
  const log = (line) => lines.push(line);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[org]] = await conn.query(
      `SELECT id FROM organizations WHERE name = ? AND deleted_at IS NULL ORDER BY created_at ASC, id ASC LIMIT 1`,
      [ORG_NAME]
    );
    if (!org) throw new Error(`No "${ORG_NAME}". Run npm run seed first.`);
    const [[area]] = await conn.query(`SELECT id FROM areas WHERE organization_id = ? AND name = ?`, [
      org.id,
      AREA_NAME,
    ]);
    const [[worker]] = await conn.query(
      `SELECT id FROM users WHERE organization_id = ? AND phone = ? AND deleted_at IS NULL`,
      [org.id, WORKER_PHONE]
    );
    if (!area || !worker) throw new Error("The demo area or Field Worker A is missing. Run npm run seed first.");

    const form = await ensureVersionWithLocation(conn, org.id, log);
    if (form.requiresConsent) {
      throw new Error(
        `${FORM_TYPE} version ${form.version} requires consent; demo households would need a consent block. ` +
          "Capture them on a phone instead."
      );
    }
    const definition = { formType: FORM_TYPE, version: form.version, fields: form.fields };

    let counter = await nextServerCounter(conn, org.id);
    let inserted = 0;
    for (const household of HOUSEHOLDS) {
      const [[existing]] = await conn.query(`SELECT id FROM records WHERE id = ?`, [household.id]);
      if (existing) continue;

      const payload = {
        householdName: household.name,
        memberCount: 3 + (counter % 4),
        visitDate: dateIn(-14, timeZone),
        [form.locationKey]: {
          lat: household.lat,
          lng: household.lng,
          accuracyM: household.accuracyM,
          capturedAt: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, ".000Z"),
        },
        ...(household.dueInDays === null ? {} : { [form.followUpKey]: dateIn(household.dueInDays, timeZone) }),
      };
      const checked = validatePayload(definition, payload);
      if (checked.error) throw new Error(`Demo household ${household.name}: ${checked.error.message}`);

      const shortCode = `${RESERVED_PREFIX}-${String(counter).padStart(5, "0")}`;
      await conn.query(
        `INSERT INTO records
           (id, short_code, organization_id, created_by, area_id, updated_by,
            device_id, form_type, form_version, payload, consent, version,
            created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), NULL, 1, NOW(3), NOW(3), NULL)`,
        [
          household.id,
          shortCode,
          org.id,
          worker.id,
          area.id,
          worker.id,
          NIL_DEVICE,
          FORM_TYPE,
          form.version,
          checked.value.payloadText,
        ]
      );
      counter += 1;
      inserted += 1;
    }

    await conn.commit();
    log(
      inserted > 0
        ? `Inserted ${inserted} demo households in ${AREA_NAME}, on ${FORM_TYPE} version ${form.version}. Phones get them at their next sync.`
        : "The demo households are already in place. Nothing changed."
    );
    for (const line of lines) console.log(line);
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error.message ?? error);
  process.exit(1);
});
