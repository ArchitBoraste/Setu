# Setu

Offline-first field data collection platform for community health and NGO workers.

## Hard constraints

- **Plain JavaScript only. Never TypeScript.** Not in any workspace, not for "just this file".
- **ES modules everywhere** (`import`/`export`). Never convert anything to CommonJS.
- **Raw parameterised SQL with `?` placeholders.** No ORM, no query builder. Never build SQL by string concatenation.
- Do not add dependencies unless explicitly asked. Ask first.
- `client/` is the React frontend, `server/` is the Express backend. They are not two apps for two user groups — field workers, supervisors and admins all use the same React bundle.

## The rule everything follows

The React UI never talks to the network directly. It reads and writes IndexedDB (Dexie). A separate sync layer moves data to the server later.

No code in `client/src` may assume the internet exists. If a feature breaks when the network drops, it is wrong.

Four surfaces are the deliberate exception, online-only by design and saying so on screen: conflict resolution (`client/src/conflicts`, `/api/conflicts`), record review (`client/src/reviews/ReviewQueueScreen.jsx` and `reviewService.js`, `/api/reviews`, `/api/records/:id/review`), duplicate decisions (`client/src/duplicates/DuplicateQueueScreen.jsx` and `duplicateService.js`, `/api/duplicates`) and admin (`client/src/admin`, `/api/admin`). All four are privileged decisions that two offline devices would make in an order nobody chose. None is on the path a field worker uses to capture or sync, and none may become one. A worker learns of a review through the sync feed (`/api/sync/reviews`), which only reads, and of a removed duplicate as an ordinary tombstone in their pull.

Supervisor reporting is online-only too, for a gentler reason: the dashboard, its charts and the CSV and Excel exports (`client/src/dashboard`, `/api/dashboard`, `/api/dashboard/analytics`, `/api/export`) decide nothing and write nothing, and a count cached on a phone would look current when it is not. Supervisors and admins only, with `requireLiveRole`. Their times are ISO 8601 in `APP_TIMEZONE` (default Asia/Kolkata), not the sync API's DATETIME text, because nothing reads them back as a cursor and "today" for visits due is that zone's today.

## Who sees which records: area-based sharing

- **Field workers share records within their area** (a village or ward). A field worker pulls, sees, edits and deletes every record in their own area, plus any record with **no** area that they captured themselves.
- **Supervisors and admins see the whole organisation**, and may edit or delete any record in it.
- A record with a **NULL area** is visible only to its creator and to supervisors (records from before migration 004, or captured by a worker with no area).
- The rule lives in `server/sync/scopeRules.js` (the pull and resolutions SQL state the same predicate) and `client/src/records/scope.js` (what a device renders). Push authorisation is `mayWrite` = "may see".
- A record's area is **set by the server at first insert** from the capturing user's area in the database, and **never changed by a push**. Nothing the device sends is read to set it.
- The user's area is **read from the database on every sync request** (`loadArea`), never from the token, so reassigning a worker takes effect without a new sign-in. Role comes from the verified JWT.
- `records.updated_by` is the user whose change the server last accepted — the resolver, for a resolution. NULL means not recorded.

## Record reviews

- **A review never writes to `records`.** No version bump, no `updated_at`, no `device_id`, no `updated_by`. Reviews live in the append-only `record_reviews` (migration 008), each about one `record_version`. Writing to `records` would make every review a change every device must pull, and would collide with every worker's edit in flight.
- **A record's review status is the latest review (by `reviewed_at`, then `id`) whose `record_version` equals the record's current version.** None means pending. Editing a record therefore returns it to the queue without anyone touching a review. The rule is stated three times and must stay identical: `server/reviews/reviewRules.js`, the SQL in `server/reviews/reviewSql.js`, and `client/src/reviews/reviewRules.js`.
- `POST /api/records/:id/review` names the version reviewed. It takes the records row `FOR UPDATE` first (the lock order of push and conflict resolve) and answers 409 for a stale version, a deleted record or an open conflict, 404 for another organisation's record. `reviewed_at` is `NOW(3)`, read once in the transaction. Reject needs remarks (trimmed, 1–500 characters); approve allows up to 500. Remarks are plain text everywhere, never markup.
- **On a device, compare a review with `syncedVersion`, never `version`.** `version` is the phone's own write counter. Any unsent state (pending, rejected, conflict) means "Edited since review".
- The device keeps **only the latest review per record** (Dexie `reviews`, keyed by `recordId`). `removeAccountFromDevice()` clears it with everything else.
- The reviews feed uses the pull's window and scope key. A field worker gets reviews of records their pull covers; supervisors and admins get the whole organisation's (unlike resolutions), so their list never shows a false "Pending review".

## Short record codes

- A record's human name is `<prefix>-<counter>`, e.g. `K7QM-00042`: a 4-character Crockford base32 prefix (no I, L, O, U; first character a letter, so a spreadsheet never reads it as a date) and a per-install counter, zero-padded to 5 digits and allowed to grow past 99999. The rules are `server/devices/shortCodeRules.js`, mirrored by `client/src/records/shortCode.js` (parity test `client/test/shortCodeParity.test.js`).
- **A prefix belongs to an install, never to a user.** `POST /api/devices/register` gives one per device id (table `devices`, migration 009), unique across all organisations, and answers the same prefix for the same install every time. It is called at every online sign-in and at sync start while the install has none. `ZZZZ` is reserved for records the server numbered (migration 010) and is never allocated.
- **New installs are limited; known ones never are.** A known device id is answered from its `devices` row before any limit is looked at. An unknown one counts against a per-user rate limit (10 an hour, in memory, the login limiter's approach) and then a cap: at most 5 installs the user registered first that were seen (`last_seen_at`) in the last 30 days, counted under `SELECT ... FOR UPDATE` on the user's row in a one-off READ COMMITTED transaction so parallel requests cannot overrun it. Both answer 429 with `Retry-After` and `reason` `rate_limited` or `install_cap`, and the sync screen shows the message. Rules `server/devices/registrationLimits.js`, handler `server/devices/registerDevice.js`.
- **The counter increment and the record insert are one Dexie transaction** (`insertWithShortCode`). The counter only ever goes up, even when the prefix changes. Prefix, counter and the "codes owed" flag live in Dexie `meta` beside the device id, and `removeAccountFromDevice()` clears them together.
- **Capture never waits for a prefix.** A record saved before the install has one is stored with `shortCode` null. Before every push, `ensureShortCodes()` numbers every unsent codeless record in creation order; if the install has no prefix and the server cannot be asked, the sync stops before anything is pushed.
- **A code is written only by the push that inserts the record, and never changes afterwards.** An UPDATE never touches `short_code`, and an accepted or replayed push returns the server's code, which the device adopts. `UNIQUE(organization_id, short_code)`. A code that is taken or does not carry the install's registered prefix is answered REJECT `short_code_conflict`. That rejection is not final: the device re-registers, renumbers the row with its next number and pushes it again in the same sync (at most three rounds).
- Codes appear in the worker's list (searchable, forgiving case, spaces, a missing dash and O/I/L typed for 0/1/1), the review, conflict and duplicate screens, and as the first column of the CSV and Excel exports.

## Duplicate households

- **Advisory only. Duplicate detection never changes a push verdict, and only a supervisor's decision writes to `records`.** Detection runs after the push response is sent, on the same connection, and swallows its own errors. Nothing a device does is refused for looking like a duplicate.
- Admins mark a form version's name, phone and location fields (`form_definitions.match_*_field`, migration 011); publishing makes it a new version. **A record is matched only through its own form version's marked fields**, so records captured before fields were marked are never matched.
- Normalisation and scoring are `server/duplicates/matchRules.js`, copied verbatim to `client/src/duplicates/matchRules.js` (parity test `client/test/matchRulesParity.test.js`). Names: NFC, lower case, punctuation and zero-width characters gone. Phones: last 10 digits, with Devanagari and other Indic and full-width digits read as ASCII. Locations: used only with accuracy ≤ 50 m. Same phone is a strong match; a name at least 90% similar (Jaro-Winkler) within 50 m is a medium one. Every threshold is in `MATCH_RULES`, and every match carries its reasons.
- **On the device**, saving a NEW record that looks like one on the phone asks once: "Possible duplicate of K7QM-00042 (Sunita Patil, 30 m away)", with "Open existing" and "Save anyway". A failed check lets the save through.
- **On the server**, `record_match_keys` holds each record's normalised keys (written with a version guard), and `duplicate_flags` holds one row per unordered pair (`UNIQUE(pair_low, pair_high)` on generated columns), so A-B and B-A are one flag. A dismissed pair is never flagged again.
- The supervisor queue is `GET /api/duplicates?status=open|dismissed|resolved` (keyset paging on `(created_at, id)`). "Not duplicates" dismisses. "Remove" names the record to remove and both versions shown on screen. It locks both records `FOR UPDATE` in id order, then the flag, and answers 409 for either record already deleted, an open conflict on the record being removed, or a stale version on either side. It writes the tombstone through `server/sync/serverWrite.js`, the same write the conflict resolver uses (version + 1, `device_id` = the nil UUID, `updated_by` = the supervisor), and keeps the removed record's payload in the flag row.

## Charts, Excel and PDF reports

- **Charts live in one lazy chunk** (`client/src/dashboard/reporting/`, loaded by `React.lazy` from `DashboardScreen.jsx`). `vite.config.js` keeps `reporting-*` out of the precache and caches it at runtime, so field workers never download Chart.js. Nothing outside that folder may import `chart.js`, `react-chartjs-2` or the folder's modules statically, or it lands in every worker's shell.
- **Analytics days are cut at a fixed UTC offset, `ANALYTICS_UTC_OFFSET` (default `+05:30`), not a named zone.** MySQL's zone tables are usually empty, so `CONVERT_TZ` with `'Asia/Kolkata'` returns NULL. The SQL buckets `(FLOOR(UNIX_TIMESTAMP(created_at)) + offset) DIV 86400`, an integer division so 23:59:59.999 stays on its own day. Keep it equal to `APP_TIMEZONE`'s offset; the server warns at boot if they differ. The pure rules are `server/dashboard/analyticsRules.js`, mirrored for range checks by `client/src/dashboard/reporting/reportRules.js`.
- **The Excel export has no apostrophe guard, by design.** In exceljs a JavaScript string always becomes a string cell; only a `{ formula }` object becomes a formula, and `server/export/xlsxRules.js` never builds one. Excel does not re-parse stored strings, so `=1+1` stays text, and prefixing `'` would corrupt the value. The CSV guard is needed because a CSV has no cell types.
- **The PDF report is printed by the browser, not built on the server.** "Download PDF" opens a print layout (`ReportView.jsx`, `report.css`) and calls `window.print()`. pdfkit and pdfmake do not shape Devanagari: conjuncts and vowel signs come out broken. They would also need a Devanagari font shipped and a second, server-side copy of every chart. The browser already shapes the text and draws the charts on screen. The cost is that what you get depends on the browser (see Known gaps).

## Conventions

- API responses are **camelCase**. SQL columns are snake_case, so alias them: `full_name AS fullName`. Never `SELECT *` in a route.
- All client fetches go through `apiFetch` in `client/src/lib/api.js`, always with relative `/api/...` paths. An absolute URL bypasses the Vite dev proxy and production Nginx.
- Conventional commits: `feat:`, `fix:`, `chore:`, `docs:`.
- **Supervisor and admin screens load lazily, out of the precache.** Dashboard, reviews, duplicates, conflicts and admin are `React.lazy` chunks named after their files (`DashboardScreen-*`, `AdminScreen-*`, ...), loaded from `App.jsx` through `components/LazyScreen.jsx` and cached at runtime under `setu-screens` by the charts' JS/CSS-only rule; the charts load lazily inside the dashboard. A new supervisor-only screen goes in `SUPERVISOR_SCREENS` and `SCREEN_CHUNK_URL` in `vite.config.js`. List only chunks named after a lazy screen, never a shared chunk the bundler names after a module. The build fails (`checkLazyChunks`) if the shell imports a listed chunk, a runtime pattern misses one, or a listed name produces none. `client/test/lazyChunks.test.js` fails if anything else imports these modules statically.
- Comment the **why**, not the what.
- The developer runs **Windows PowerShell**, so commands must never use `<` input redirection; use `Get-Content file | mysql ...` instead.

## Offline-first invariants — do not break these

- **Primary keys are UUIDs generated client-side**, never AUTO_INCREMENT. A device offline cannot ask the server for an ID, and two devices picking "the next number" collide.
- **Syncable tables carry `version`, `updated_at`, `deleted_at`.** Deletes are soft — a hard DELETE is invisible to an offline device, so rows become tombstones instead.
- **`DATETIME(3)`, never plain `DATETIME`.** Second precision makes the sync window miss or duplicate rows edited in the same second.
- **Sync cursors use the server's timestamp, never the device clock.** A fast phone clock silently skips records forever.
- **Sync cursors are per user, never per device.** On a shared phone, one person's sync would otherwise move the cursor past what another person never pulled.
- **A cursor is stamped with the server's scope key and honoured only in that scope.** The device stores `{ until, scope }` and sends both; the server ignores `since` if the scope is no longer the user's (moved area, role change) and reads from the beginning. Never key the cursor on the device's own idea of its area — it is stale on exactly the sync that matters.
- **The push queue is selected by `lastEditedBy` (who made the unsent change), never `createdBy`.** Otherwise one worker's edit to another's record is never pushed, or is pushed under the wrong identity on a shared phone. The unsynced counts use the same rule.
- **A row holding another user's unsent change cannot be edited on that phone** until that user syncs; editing on top would send their work under your name.
- **Sync order is push, then pull.** Pulling first returns stale versions of rows the device is about to overwrite. The pull is three feeds read in one window `(since, until]` under one scope key: resolutions, then reviews, then record pages. **The cursor moves only after all three.** A feed that saved its own cursor could move past rows another feed never delivered.
- **A pull leaves out the rows this install wrote last.** The device sends its device id on `GET /api/sync/pull`, and the server skips rows whose `device_id` matches, because that install already holds them (otherwise every push came back once as a wasted download). This is safe only while **an install's device id never outlives its records**: `removeAccountFromDevice()` clears both together, and anything else that deletes local records must remove the device id too.
- **`authCache` holds exactly one row** — the person signed in on this device. Never cache another user's hash or tokens.
- The client decides what to *render*; the server decides what is *allowed*. Always re-check roles from the verified JWT, never from anything the client sends. Privileged online routes (`/api/conflicts`, `/api/reviews`, `/api/records/:id/review`, `/api/admin`) also re-check active and role in the database with `requireLiveRole`.

## Known gaps (do not "fix" silently — raise them first)

Auth
- The login rate limit (`server/utils/loginLimiter.js`) is in memory and per process. A restart forgets every count, and several server processes would each allow their own five tries per number. Running more than one process needs a shared store first.
- Anyone who knows a worker's phone number can lock it out of online sign-in for 15 minutes with five wrong passwords, and do it again as soon as it lifts. The device does not fall back to offline sign-in on a 429, only when the server is unreachable.
- The global cap (100 failed logins a minute, across all numbers) refuses every online sign-in while it is engaged, correct passwords included. Anyone who can reach the API can trigger it, and it lifts within a minute of the flood stopping.
- Login accepts only ASCII digits (optional leading `+`) and answers anything else with 400. `users.phone` uses `utf8mb4_0900_ai_ci`, which matches Devanagari or fullwidth digits to the ASCII number, so allowing them would give one account endless spellings, each with its own rate-limit count. A keyboard typing Marathi digits used to sign in online by that accident and now cannot. Phones must be stored as ASCII digits.
- The dummy hash compared for unknown phone numbers and every stored password hash share one `BCRYPT_ROUNDS` (`server/utils/passwords.js`). Changing it does not rehash stored accounts, so until each password is next set, unknown and registered numbers are distinguishable by timing.
- Deactivating a user or resetting their password revokes all their refresh tokens. A deactivated user is refused at once by sync (`loadArea`) and by `/api/conflicts` and `/api/admin` (`requireLiveRole`), which re-read the account on every request. A password reset does not end an access token already issued: it works for up to 15 minutes, then its refresh fails. A phone they already signed in on still opens offline with the old password for up to 7 days, though nothing captured there will sync.
- On a shared phone, a second worker cannot sync the first worker's unsent changes and can wipe them via Remove account; the screen warns but cannot prevent it. Those rows are also locked against the second worker's edits until the first worker syncs.
- Sync reads role from the JWT, so a supervisor demoted to field worker keeps organisation scope for sync until their access token expires (up to 15 minutes). Area, by contrast, is read from the database on every request, and `/api/conflicts` and `/api/admin` check role in the database too.

Areas
- Moving a household or reassigning a worker between areas has no automatic device cleanup; see docs/design/household-move.md.
- Reassigning a worker does not remove the old area's records from their phone. The list hides them, but IndexedDB keeps them, so a lost phone still exposes the old area until the account is removed.
- A worker moved to another area has pending edits to old-area records refused as `forbidden` (and hidden from their list), and never receives resolutions for conflicts they raised there; such a row stays locked, hidden, on their phone. Captures made before the move but pushed after it are filed under the NEW area.
- There is no way to move a household between areas. Changing `records.area_id` by hand does not move `updated_at`, so devices in the new area never receive the record and devices in the old one keep their copy.
- Records created before migration 004 keep `area_id` and `updated_by` NULL (visible to their creator and supervisors only; last editor shown as "not recorded"). They are deliberately not backfilled.
- A field worker's pull uses `area_id = ? OR (area_id IS NULL AND created_by = ?)`, which MySQL answers with a filesort. Fine at village size; split into a `UNION ALL` if an area reaches tens of thousands of rows.
- `npm run demo:reset` hard-deletes records, conflicts, reviews and refresh tokens in **every** organisation in the database. Its only guard is refusing to run with `NODE_ENV=production`.

Sync
- Idempotency remembers one writer: `records.device_id` holds only the last accepted device, so a retry that outlives another device's edit is filed as a false conflict instead of a replay. Area sharing makes this likelier: several phones now write the same records.
- `PULL_COMMIT_LAG_MS` (1s) is a judgement, not a proof: a push or resolve transaction held open longer can commit below a cursor already handed out, and that row is never delivered.
- Tombstones are never pruned, on the server or on any device that pulled them.
- Supervisors and admins pull the whole organisation onto one device, so one lost supervisor phone exposes every household. A field worker's phone exposes their whole area, not only their own captures.
- The resolutions feed for supervisors and admins is narrower than their pull: only conflicts they raised or records they captured. A field worker's feed covers every record their pull covers.
- A sync during which the user's area or role changes stops with the cursor unmoved (`scopeChanged`); the next sync re-reads the new scope from the beginning.
- On a shared phone, a supervisor's organisation-wide pull moves a worker's rows forward, so that worker is not told about a resolution the supervisor's pull already applied.
- `records` keeps no history: an ordinary accepted push overwrites the previous payload with no copy kept; only resolutions preserve what they replace (`superseded_*`).

Conflicts
- A conflicted row cannot be edited or deleted on the device — allowing it re-queues the row against its stale base and restarts the conflict loop.
  Mitigation: resolving the conflict makes the row editable again so the worker can delete it; a resolution itself deletes only when the losing push was a deletion (`submitted_deleted`).
- A worker who dismisses a resolution notice loses the only view they have of the earlier version; it survives in `record_conflicts`, readable by supervisors, not by them.

Reporting
- A CSV or Excel export holds one pooled connection (of ten) and a read snapshot until its last page is read, so a slow or stalled client keeps both until its socket closes. A few simultaneous exports could starve sync of connections.
- An export builds each page of 500 rows in memory before writing it. Payloads may be up to 256 KB, so the worst case is about 128 MB for one page; typical payloads make it well under 1 MB. The Excel writer also holds roughly a page of zipped output while the socket drains.
- The analytics date range applies only to records captured in it. Visits due and open conflicts are always "now". Open conflicts count conflicts on records since deleted, as the dashboard tile and the conflict queue do.
- The charts chunk is not precached, nor are the supervisor and admin screens. After a deploy, a shell still on the old build asks for its old chunk name. That works if this device cached the chunk earlier. Otherwise the charts or the screen show a "could not be loaded" message until the update prompt's Reload installs the new build; a plain page reload keeps the old service worker. The runtime cache keeps only responses typed as JavaScript or CSS, so the SPA fallback's `index.html` (or a captive portal's page) is never stored under a chunk's name.
- The PDF's running header, footer and "Page X of Y" use `@page` margin boxes (Chrome/Edge 131+). Other browsers print the report without them; the title block and footer note inside the sheet still carry the filters and generated time. Print output has been checked only in Edge.
- exceljs brings in dependencies with `npm audit` findings: `unzipper` (Zip Slip, used only when reading a workbook, which the server never does), `uuid`, `archiver` and `glob`. Fixing them by force downgrades exceljs to 1.7.0.
- The dashboard's "last change" for a worker is the latest `updated_at` among records whose last accepted change was theirs. `records` keeps no history, so a change someone else has since overwritten no longer counts: the value can be older than their real last change, never newer.
- "Households" on the dashboard counts every live record of every form type.
- A downloaded CSV is the organisation's household data in a file the app no longer controls. The server logs who exported which form and how many rows, nothing more.

Reviews
- **Deploy order:** apply migration 008 before starting the new server, and ship the server before the client. A new client against an old server gets 404 from `/api/sync/reviews`, and every sync fails.
- `bench/lib/device.js` and `docs/evaluation.md` do not model the reviews feed. Every sync now makes at least one more GET, so bench numbers describe the protocol from before reviews until the mirror is updated.
- The queue's tabs walk records by `(updated_at, id)` and work out each row's status with a correlated subquery. A tab with few matches in a large organisation reads many rows to fill one page. Storing the status would need writing it on every push, and pushes must not have to know about reviews.
- Two reviews of one record in the same millisecond are ordered by `id` (a random UUID), not by who pressed first. Server, SQL and device all pick the same one.
- Approval is not a lock. A worker may edit an approved record, which sends it back to Pending. That is by design.
- A phone keeps only the latest review per record. Earlier remarks stay on the server; the supervisor's record view shows the newest 20.
- A supervisor's phone holds the remarks of every review in the organisation, as their pull holds every household.
- On the worker's list, the sync badge already reads "rejected" for a push the server refused (a sync state), and the review badge reads "Rejected" (a supervisor's decision). One record never shows both: a refused push counts as "Edited since review". The two words still mean different things.
- Remarks go into the CSV export (escaped against formula injection) and live on every phone in scope. Nothing stops a reviewer from writing a household's personal details into them.

Short codes
- **Deploy order:** apply migrations 009, 010 and 011, start the new server, then ship the client. A new client against an old server cannot register, and every sync of an install without a prefix stops before pushing.
- A record inserted by an older build (no `shortCode` on the wire) is stored with `short_code` NULL. Re-running migration 010 numbers it under `ZZZZ`. The migration is re-runnable and continues the `ZZZZ` counter.
- Migration 010 does not move `updated_at`, so the change is invisible to the delta pull. The client's Dexie v10 upgrade sets a one-time `refetchAll:<userId>` flag: the next sync pulls the whole scope once, without the device-id exclusion, so codes reach rows the device already holds. This costs one full download per user per device.
- A user with a 6th install inside 30 days (a lost phone, a cleared browser, Remove account and sign in again) cannot register it until one of their 5 has gone 30 days without an online sign-in. Until then that install captures but never syncs; the 429 says so and when it lifts. There is no admin action to retire an install and free a slot sooner.
- "Active" is `last_seen_at`, which moves only when an install asks again (online sign-in, or a sync that still has no prefix). An install on a shared phone counts against whoever registered it first, and anyone signing in there keeps it active.
- The registration rate limit has the login limiter's gaps: a restart forgets it, and several processes would each allow their own 10. The cap is read from the database and holds regardless. Prefixes are now bounded per account, not overall: an organisation with many accounts can still mint 5 per account per 30 days.
- `npm run demo:reset` deletes `devices`. An install that still holds its old prefix gets a different one on its next sync, through `short_code_conflict` and re-registration. Codes already written on cards then name records that no longer exist.
- `bench/lib/device.js` does not model registration or codes: it pushes `shortCode` null, as an old build would.

Duplicates
- No transliteration: "सुनीता पाटील" and "Sunita Patil" are strangers to the scorer.
- Candidates come from the phone index and a lat/lng bounding box (at most 50 each). Two records with similar names but no locations are never compared, and there is no area + name index.
- Records captured under a form version without marked fields are never matched, on the server or the phone. Marking fields in a later version does not reach them: an edit keeps a record on its own version, and nothing re-scores old records.
- Detection runs after the response, so a crash between the commit and detection loses that record's flags until its next edit. A record removed as a duplicate leaves the worker's list at their next pull with no notice saying why.
- The device's check sees only the records on that phone. Two workers on two phones can still capture the same household; the server flags the pair after both push.
- The removed payload is kept in `duplicate_flags.removed_payload`. There is no restore button: undoing a removal means an admin copying it back by hand.

## Working style

- Verify the previous step's files exist before building on them. Stop and report if something is missing.
- Show the diff. Do not commit unless asked.
- Say what you think is risky or wrong about a design instead of just building it.