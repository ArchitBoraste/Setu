import { pool } from "./index.js";
import { seedDemoData } from "./demoData.js";
import { config } from "../config/env.js";
import { createAttachmentStore } from "../attachments/attachmentStore.js";

// `npm run demo:reset`: back to a clean demo between rehearsals.
//
// Deletes every collected record, every conflict, every review, every
// duplicate flag and match key, every consent event, every sensitive-access log
// entry, every registered install (and with it its short-code prefix) and
// every refresh token, and every photo (rows, and the whole ATTACHMENT_DIR
// folder) — in every organisation in this
// database, not only the demo one — and then runs
// the seed. Users, organisations, areas and form definitions are kept (the seed
// makes sure the demo ones are right, and that household_survey version 1 is
// published).
//
// These are hard DELETEs, which the rest of the system never does to records:
// a device that still holds a copy will never be told the row is gone. That is
// acceptable only because a reset is always followed by resetting every browser
// used in the demo. See the run sheet.
//
// Wipe and seed are one transaction. If the seed fails, nothing is deleted.

async function main() {
  // A development convenience only. It must not be one mistyped command away
  // from destroying a real organisation's field data.
  if (process.env.NODE_ENV === "production") {
    throw new Error("demo:reset refuses to run with NODE_ENV=production.");
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Conflicts and reviews first: both reference records with a RESTRICT
    // foreign key. A review left behind would also be delivered by the sync
    // feed about a record id that no longer exists anywhere.
    const [conflicts] = await conn.query(`DELETE FROM record_conflicts`);
    const [reviews] = await conn.query(`DELETE FROM record_reviews`);
    // Flags and match keys reference records with RESTRICT foreign keys too.
    const [flags] = await conn.query(`DELETE FROM duplicate_flags`);
    await conn.query(`DELETE FROM record_match_keys`);
    // Consent events and the access log name records with RESTRICT foreign
    // keys as well. The access log is an audit trail, and it goes only because
    // every record it could name is going too.
    const [consentEvents] = await conn.query(`DELETE FROM consent_events`);
    const [accessLog] = await conn.query(`DELETE FROM sensitive_access_log`);
    const [records] = await conn.query(`DELETE FROM records`);
    // Photo rows; their files are emptied from ATTACHMENT_DIR after the
    // commit below. Every one of them belongs to a record that is going.
    const [photos] = await conn.query(`DELETE FROM attachments`);
    // Every browser used in the demo is reset afterwards, so every install id
    // is new and every prefix can go. A browser that was not reset registers
    // again at its next sign-in, is given a new prefix and renumbers anything
    // it has not sent.
    const [devices] = await conn.query(`DELETE FROM devices`);
    // Push subscriptions name those installs. A browser that is reset loses its
    // subscription too, and one that is not turns notifications on again.
    const [pushSubs] = await conn.query(`DELETE FROM push_subscriptions`);
    // Every device has to sign in again after a reset. Old sessions would
    // otherwise keep syncing phones whose copies no longer exist here.
    const [tokens] = await conn.query(`DELETE FROM refresh_tokens`);

    const lines = await seedDemoData(conn);
    await conn.commit();

    // The files, after the rows: a failed seed above rolls back and keeps
    // both. Emptied whole, half-finished uploads included.
    await createAttachmentStore(config.attachments.dir).deleteEverything();

    console.log(
      `Wiped database "${process.env.DB_NAME}": ${records.affectedRows} records, ` +
        `${photos.affectedRows} photos (and ${config.attachments.dir}), ` +
        `${conflicts.affectedRows} conflicts, ${reviews.affectedRows} reviews, ` +
        `${flags.affectedRows} duplicate flags, ${consentEvents.affectedRows} consent events, ` +
        `${accessLog.affectedRows} access log entries, ${devices.affectedRows} devices, ` +
        `${pushSubs.affectedRows} push subscriptions, ` +
        `${tokens.affectedRows} refresh tokens.`
    );
    for (const line of lines) console.log(line);
    console.log(
      "Now reset every browser used in the demo (see the run sheet) — they still " +
        "hold copies of the records that were just deleted."
    );
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
