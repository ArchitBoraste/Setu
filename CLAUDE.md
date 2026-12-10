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

Withdrawing consent and revealing a sensitive answer (`client/src/masking/revealService.js`, `/api/records/:id/withdraw-consent`, `/api/records/:id/reveal`) are online-only for the same reason and live on those screens. The access log (`client/src/admin/AccessLogScreen.jsx`, `/api/admin/access-log`) is part of admin. A worker learns of a withdrawal only through their pull or a refused push, and their phone then deletes the record.

Viewing a photo the phone does not hold is a read over the network outside sync (see Photos). It decides and writes nothing on the server, and offline the record still opens, edits and syncs, with a placeholder where the photo would be. Uploading photos is part of sync, never of capture.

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

## Consent (DPDP Act 2023)

- **A form version may require consent** (`form_definitions.requires_consent`, `consent_statement`, migration 012). The admin ticks "Requires consent" and writes the statement in any script; it is NFC-normalised and trimmed, and like the fields it is part of the version, immutable once published. Rules: `server/consent/consentRules.js`, mirrored by `client/src/consent/consentRules.js` (parity test `client/test/consentParity.test.js`).
- **On the phone, a NEW record on such a version shows the statement first** (`ConsentPrompt.jsx`): "Consent given (verbal)" opens the form, "Consent refused" saves nothing and keeps no trace. Offline, like all capture. An edit never asks again.
- **The consent block** `{ given: true, method: "verbal", formVersion, statementHash, capturedBy, capturedAt }` travels in the push envelope as `consent`, **sent and read on INSERT only** (like `shortCode`), and stored in `records.consent`, never changed after. `statementHash` is SHA-256 of the statement's UTF-8 bytes, lower-case hex, computed on the phone by `client/src/lib/sha256.js` (no dependency). `capturedBy` is overwritten with the pusher's id; `capturedAt` is the phone's clock, informational only.
- **The server REJECTs `consent_missing`** (final) when a consent-required version's insert has no block, or one with the wrong version, hash, method or shape. The insert also writes a `consent_events` 'given' row in the same transaction.
- **Withdrawal is an erasure**, `POST /api/records/:id/withdraw-consent { reason }` (supervisor/admin, `requireLiveRole`, reason 3–500 characters), one transaction in `server/consent/withdrawConsent.js`. It locks the record `FOR UPDATE` first, then:
  - writes a tombstone through `serverWrite.js` with payload `{}`, keeping an existing `deleted_at`;
  - sets `records.consent_withdrawn_at`;
  - closes open conflicts as `kept_server`;
  - empties every conflict copy;
  - empties `duplicate_flags.removed_payload` and redacts the reasons of every flag naming the record (a distance is a location);
  - blanks `record_match_keys` at the new version, so a late detection cannot write them back;
  - sets every review's remarks to `[redacted]`;
  - deletes every `attachments` row of the record and its folder under `ATTACHMENT_DIR` (photos and unfinished uploads), before the commit;
  - writes a `consent_events` 'withdrawn' row.

  `WITHDRAWAL_SCRUB` lists every column scrubbed and every column kept with why, and `server/test/withdrawConsent.test.js` fails if a table gains a JSON or text column it does not list. Kept: the short code, the consent block (hash and version, no answers), consent events and the access log.
- **A push for a withdrawn record is REJECTed `consent_withdrawn` whatever its base version**, checked right after the lock, before `mayWrite`. Resolving its conflict answers 409, and so does revealing it. Exports never include it.
- **The phone purges a withdrawn record: the row, its unsent edits, its conflict and notice copies, its review, and its photos** (`client/src/records/consentPurge.js`). It learns of the withdrawal three ways: a push answered `consent_withdrawn`, a pulled row with `consentWithdrawnAt` (`PULL_ACTION.PURGE`), or a resolution whose record carries it (`RESOLUTION_ACTION.PURGE`). Each is decided before any other rule. This is the one exception to the unsent-work rule below; see Offline-first invariants.

## Sensitive fields and the access log

- **A field may be marked `sensitive` in a form version.** Once a published version marks a key, every later version must too (`checkKeyStability`).
- **The server is the boundary.** Every supervisor and admin read API masks sensitive answers before they leave the server:
  - `GET /api/reviews`
  - `GET /api/records/:id/review`
  - `GET /api/conflicts` (with `sensitiveDiffers`, because two masks can look alike)
  - `GET /api/duplicates`
  - the CSV and Excel exports (masked columns' headers end " (masked)")

  `/api/dashboard` and `/api/dashboard/analytics` return aggregates only. Masking rules: `server/masking/maskRules.js`, a byte-identical copy of `client/src/masking/maskRules.js` (parity test `client/test/maskRulesParity.test.js`). Phone: last 4 digits. Text: first character + `•••`. Date: year only. Location: 2 decimals. Photo: the count, `2 photos •••`. Number, choice, yes/no and unknown types: `•••`. `server/test/maskedEndpoints.test.js` fails if a route file returns a payload without masking it.
- **A conflict merge never carries a sensitive value from the screen.** The client sends `picks` (`server`/`worker` per key), and the resolve route fills each sensitive key from the locked copy picked (`fillSensitiveAnswers`), ignoring the request's value.
- **Reveal**: `POST /api/records/:id/reveal { field, reason }`, supervisor/admin, `requireLiveRole`, reason 3–200 characters. It answers the record's CURRENT value of one marked field and writes a `sensitive_access_log` 'reveal' row before it answers. A failed log write means no value. Rate limit: 30 reveals per user per 15 minutes, in memory (`server/masking/revealLimits.js`, the login limiter's approach); 429 with `Retry-After`.
- **Admin-only unmasked export**: `POST /api/export/sensitive/records.csv|.xlsx { formType, includeDeleted?, reason }` (`requireRole("admin")` + `requireLiveRole("admin")`). It writes an 'export' log row before the first byte is sent.
- **Access log screen**: admin-only, `GET /api/admin/access-log` with keyset paging on `(accessed_at, id)` DESC and filters for user and date range (the analytics day cut). Lazy chunk `AccessLogScreen-*`. The log holds field keys and reasons, never values.
- **The sync feeds mask for supervisors and admins** (`server/masking/syncMasking.js`). They capture and edit on the phone like workers, so their sync cannot simply stop; instead `GET /api/sync/pull`, `/api/sync/resolutions` (record, filed and replaced copies) and the push answers (conflict copy, and the accepted record as `payload` + `maskedFields`) carry sensitive answers masked, each record naming its `maskedFields`. A field worker's feeds stay whole. `server/test/syncMasking.test.js` holds the route to it.
  - **A mask in a push means "not changed by me".** `validateEnvelope` leaves masked sensitive answers (`isMaskedValue`: exactly a shape `maskValue` writes) out of its check; `applyOne`, after the `FOR UPDATE` lock and before `classifyPush`, puts the stored answer back (`restoreMaskedAnswers`, also for a stale base, so a conflict copy never holds a mask), then validates the whole payload. An insert carrying a mask is REJECTed `sensitive_masked` (final). No mask is ever stored. This applies to every role, because a worker on a phone a supervisor also uses can meet masks.
  - **On the phone, a masked answer is read-only** (`client/src/masking/lockedAnswers.js`), and for a supervisor or admin every sensitive field of a record already on the server is. The edit shows the mask and the save sends back exactly what the row held.
  - **Rows already on a phone are swapped to the right shape by its next sync.** `maskRefetchNeeded` (`client/src/sync/pullRules.js`) re-reads the whole scope, without the cursor or the device-id exclusion, when a synced row the user may see is held whole on a supervisor's phone or masked on a worker's; `classifyPulledRow` then OVERWRITEs a synced row at the same version whose `maskedFields` differ. A supervisor's phone also masks the conflict and notice copies it holds (`maskHeldCopies`). Unsent rows are never touched.
- **On a worker's phone, sensitive answers are shown masked with a local "Show sensitive answers" toggle** (`client/src/masking/deviceMasking.js`). It is not logged and **is not a boundary**: the phone holds full values in IndexedDB (encrypted at rest, see Encrypted local storage) because the worker needs them at the household.

## Charts, Excel and PDF reports

- **Charts live in one lazy chunk** (`client/src/dashboard/reporting/`, loaded by `React.lazy` from `DashboardScreen.jsx`). `vite.config.js` keeps `reporting-*` out of the precache and caches it at runtime, so field workers never download Chart.js. Nothing outside that folder may import `chart.js`, `react-chartjs-2` or the folder's modules statically, or it lands in every worker's shell.
- **Analytics days are cut at a fixed UTC offset, `ANALYTICS_UTC_OFFSET` (default `+05:30`), not a named zone.** MySQL's zone tables are usually empty, so `CONVERT_TZ` with `'Asia/Kolkata'` returns NULL. The SQL buckets `(FLOOR(UNIX_TIMESTAMP(created_at)) + offset) DIV 86400`, an integer division so 23:59:59.999 stays on its own day. Keep it equal to `APP_TIMEZONE`'s offset; the server warns at boot if they differ. The pure rules are `server/dashboard/analyticsRules.js`, mirrored for range checks by `client/src/dashboard/reporting/reportRules.js`.
- **The Excel export has no apostrophe guard, by design.** In exceljs a JavaScript string always becomes a string cell; only a `{ formula }` object becomes a formula, and `server/export/xlsxRules.js` never builds one. Excel does not re-parse stored strings, so `=1+1` stays text, and prefixing `'` would corrupt the value. The CSV guard is needed because a CSV has no cell types.
- **The PDF report is printed by the browser, not built on the server.** "Download PDF" opens a print layout (`ReportView.jsx`, `report.css`) and calls `window.print()`. pdfkit and pdfmake do not shape Devanagari: conjuncts and vowel signs come out broken. They would also need a Devanagari font shipped and a second, server-side copy of every chart. The browser already shapes the text and draws the charts on screen. The cost is that what you get depends on the browser (see Known gaps).

## Encrypted local storage

**Threat model.** Protects household data on a lost or stolen phone, or a copied browser profile: what IndexedDB holds is ciphertext, and the key exists only in memory while the app is unlocked. It does **not** protect against someone using an unlocked app, or against XSS or malware in the page: both see what the app sees.

- **Secure context only.** WebCrypto exists only over HTTPS or on localhost. Without it the app shows "This app needs a secure connection (HTTPS or localhost)" and offers neither sign-in nor capture. There is no plaintext fallback. The demo runs on localhost and over the Cloudflare tunnel (HTTPS); a phone on `http://192.168.x.x` cannot use the app.
- **`client/src/crypto/cipher.js` is the only file in `client/src` that touches WebCrypto.** AES-GCM-256, envelope `{ v: 1, iv, ct }` with a fresh 12-byte IV per write, additional data `setu:<table>:<id>:<field>`, so a ciphertext copied into another record or field does not open.
- **Keys** (`crypto/keyring.js`). A random data key (DEK) per user per install, stored only wrapped:
  - under the password: PBKDF2-SHA-256, 600,000 iterations, a 16-byte salt, run once per sign-in or unlock, then HKDF with two info strings for the wrapping key and the offline verifier. The verifier cannot unwrap anything. Both live in `authCache` (`kdf`, `offlineVerifier`, `keyId`, `wrappedDek`), so they exist only for the one user signed in there;
  - under the user's **recovery key**: 32 random bytes per user, made at their first online sign-in after migration 013, stored in `users.recovery_key_enc` under `RECOVERY_MASTER_KEY` (`server/auth/recoveryKeys.js`), and sent **only** with a successful online sign-in by an active user. The wrapping lives in Dexie `keyring` (one row per user per install), which another user's sign-in keeps, because nothing on the phone can open it.

  An online sign-in finds the DEK (password wrapping, else recovery wrapping, else a new one) and re-wraps it under the password just accepted. That is how a phone recovers after an admin resets a password, and it is all an online password change does: **nothing is re-encrypted.** A deactivated user gets no recovery key, so their data stays locked.
- **The unlocked DEK is a non-extractable CryptoKey held only in `crypto/keySession.js`**, never in IndexedDB (not even as a CryptoKey, which the browser would write to disk), localStorage, sessionStorage or a cookie. Beside it sits a cache of opened values, keyed by table, id and field and checked against the envelope's IV.
- **Locking.** A reload with a live session shows **Unlock** (password only, same lockout counter as offline sign-in), and **nothing touches the network until it succeeds**. The app also locks after 15 minutes idle (`VITE_AUTO_LOCK_MINUTES`; checked again when the page becomes visible) and on sign-out and Remove account, which drop the key and empty the cache. Locked, the record screens are unmounted and sync does not run (`summary.locked`, which the screen explains).
- **What is sealed** (`client/src/db/sealed.js`, `SEALED_FIELDS`):
  - `records`: `payload`, `consent`, `serverConflict`, `resolvedNotice`, `syncError`, `createdByName`, `updatedByName`;
  - `reviews`: `remarks`, `reviewedByName`;
  - `authCache`: `accessToken`, `refreshToken`;
  - `attachmentBytes`: `bytes` (a photo file, as a binary envelope; see Photos).

  **What stays plaintext** (`PLAIN_FIELDS`, needed for indexes, sync and counts): ids, organisation, area, form type and version, `createdBy`/`lastEditedBy` (user ids), device id, `maskedFields` (field keys only), version, `syncedVersion`, `syncState`, short code, timestamps, `deletedAt`, `sealedWith`. `authCache` keeps only non-secret metadata in the clear (user id, phone, name, role, area, wrapped keys, salt, verifier). `client/test/atRest.test.js` fails if a stored field is on neither list, or if a known household string, staff name or token appears anywhere in IndexedDB.
- **Every write of a sealed field goes through `db/sealed.js`**, and every read of one comes back through it opened. Inside a Dexie transaction crypto runs through `Dexie.waitFor`, because an await on WebCrypto would let the transaction commit. Pull pages, push answers and reviews are sealed in parallel before their transaction opens.
- **Shared phones: per-user keys.** Each sealed row carries `sealedWith` (a random key id, nothing personal). A user opens only rows sealed with their own key:
  - A row sealed for someone else that holds their **unsent work or an unread notice** (`heldForItsOwner`) is never touched by another user's sync. The one exception is the consent purge, which deletes it.
  - Any other row sealed for someone else is a copy of the server's record. `keyRefetchNeeded` (`sync/pullRules.js`) makes the incoming user's next pull re-read their whole scope, without the cursor or the device-id exclusion, and the copy is replaced, sealed for them. This costs one full pull each time the phone changes hands, like masking.
  - Reviews sealed for someone else are re-read from the start of the reviews feed the same way.
- **Migration.** A Dexie upgrade has no key, so v11 only adds `keyring`. The first unlock seals the plaintext rows this user may claim (their unsent work and any synced row) in batches of 200, with progress in meta (`sealMigration:<keyId>`), so an interruption resumes. Reads accept both shapes until then. After the pass, a claimable plaintext row is logged as a bug. An `authCache` row from before holds a bcrypt `offlineHash`: the first password it accepts (online or offline) makes the DEK, replaces the hash with the new verifier, and seals the tokens.
- **Sync.** The push opens rows just before sending, and everything the server answers or sends is sealed before it is stored. Masked-field rules and the consent purge read only plaintext metadata or opened rows, and keep working.

## Photos

- **A form version may have `photo` questions** (`maxCount` 1–5, default 1; `MAX_PHOTOS_PER_FIELD`). The answer is a list of lower-case UUID attachment ids, never image data; no photos is `null`. Rules: `server/forms/formRules.js`, mirrored by `client/src/forms/formRules.js` and `client/src/photos/photoRules.js` (parity in `client/test/photoForm.test.js`). A photo question can be marked sensitive; its mask is `"2 photos •••"` (how many, never which: an id is a way to ask for the image).
- **Capture is offline, like all capture.** `PhotoField.jsx` takes the camera's (or gallery's) file, `photos/compress.js` decodes it with `createImageBitmap` (EXIF rotation applied) and re-encodes it on a canvas: 1600 px long edge, WebP where the browser can write it (else JPEG), quality 0.7 stepping down by 0.1 to 0.4, then shrinking the picture by 80% up to four times, until it is under 400 KB; a 320 px thumbnail under 64 KB. The sizing rules are `photos/compressionRules.js` (pure). **Re-encoding strips EXIF, GPS included, and that is intended**: a canvas keeps pixels only. A location the form wants is its own question.
- **The record id is minted when the form opens** (`freshForm`), because a photo is stored the moment it is taken, under its record. So **a form left unsaved deletes its photos**: Cancel, consent refused, another record opened, the capture screen unmounting (auto-lock, sign-out), and a photo removed or retaken before Save all call `discardUnsavedPhotos`, which deletes this user's *pending* photos of that record that no stored version names. What slips past (a tab closed) is deleted by `sweepOrphanPhotos` at the start of every push, once a day old. `client/test/photoDiscard.test.js`.
- **Dexie v12**: `attachments` (one row per photo, plaintext metadata only: ids, record, field, owner, state, sizes, upload progress, timestamps) and `attachmentBytes` (`[id+variant]`, the full image and the thumbnail, each a **binary envelope** `{ v: 1, iv, bin }` from `cipher.sealBinary`, additional data `setu:attachments:<id>:bytes|thumb`). States: `pending` (taken here, not on the server), `uploaded` (on the server, record not yet accepted), `cached` (a copy of the server's). `removeAccountFromDevice()` clears both with everything else.
- **Photos go up before the record, in the sync, never on the capture path** (`sync/photoUpload.js`). Chunked and resumable: `POST /api/attachments` (init, idempotent; answers which chunks the server holds), `PUT /api/attachments/:id/:variant/chunks/:n` (256 KiB raw, `X-Chunk-Sha256`), `POST .../complete` (joins, checks each whole file's SHA-256 and that it really is JPEG or WebP by magic bytes), `GET .../status`. Nothing about progress is trusted from the phone: a tab closed mid-upload resumes at the next sync from the server's count. `photos/uploadRules.js` says what each refusal means (restart, resume, wait, drop, fail). A record whose photos did not all go up is held back, still pending, with the reason on the row.
- **The retry outcome.** The server never accepts a payload naming a photo new to the record that it does not hold complete (`attachmentsVerdict` in `server/sync/pushRules.js`), whatever the verdict would have been. Missing or incomplete is `status: "retry"`, `reason: "attachments_pending"`, with `missing` ids: **not a verdict and not final**. The phone re-queues the photos it still holds and pushes the record again in the same sync (at most `MAX_PHOTO_ROUNDS`); one it no longer holds leaves the record pending with "remove it and take it again". A photo that is another user's, another record's or another question's is REJECT `invalid_attachment` (final). An older client reads `retry` as `failed` and keeps the row pending, which is right for it.
- **Viewing is a read over the network outside sync, and it never stands in the way of anything.** `photos/photoFetch.js` shows a photo from the phone if it holds it, else fetches `GET /api/attachments/:id/thumb|full` once and keeps it **sealed** in a 50 MB LRU cache (`PHOTO_CACHE_BYTES`, `evictionPlan`: only `cached` rows are ever evicted). Offline, the record still opens, edits and syncs; the thumbnail says the photo shows when online. The server answers `Cache-Control: private, no-store`, and the service worker's `/api/` route is NetworkOnly (`RUNTIME_CACHING` in `vite.config.js`, held by `client/test/serviceWorkerRoutes.test.js`): neither browser cache may hold a photo, because both are plaintext on disk.
- **Who sees a photo** is who sees its record (the scope rule, re-checked per request with the area from the database), and only while the record or an open conflict copy still names it (`JSON_CONTAINS` in MySQL; no answer is read into the process).
- **A sensitive photo is refused to supervisors and admins (403 `masked`) until revealed.** `POST /api/records/:id/reveal` on a photo field logs the reveal, then answers the ids with a **grant** per photo: an HMAC over user, attachment and expiry (`server/attachments/revealGrants.js`, key derived from `JWT_SECRET`), valid 5 minutes, sent as `X-Reveal-Grant` (a header, never a URL). Useless to another user or for another photo. A revealed photo lives in an object URL until the screen closes and is never written to IndexedDB.
- **Files live on disk under `ATTACHMENT_DIR`**, never in MySQL (migration 014, table `attachments`). Limits: `ATTACHMENT_MAX_BYTES` per full image (1 MiB), 128 KiB per thumbnail, 60 uploads per record, `ATTACHMENT_DAILY_MB_PER_USER` (200) declared per account per 24 hours, and 900 upload requests per account per 15 minutes (`uploadLimits.js`, in memory). Uploads not completed within 24 hours are swept, rows and files (`attachments/cleanup.js`).
- **Photos are deleted with their record**: consent withdrawal (rows and the record's folder, before the commit), duplicate removal (the same), and `npm run demo:reset` (everything). The phone's consent purge deletes its photos of the record too. CSV and Excel exports carry a photo count, never ids or images.

## Conventions

- API responses are **camelCase**. SQL columns are snake_case, so alias them: `full_name AS fullName`. Never `SELECT *` in a route.
- All client fetches go through `apiFetch` in `client/src/lib/api.js`, always with relative `/api/...` paths. An absolute URL bypasses the Vite dev proxy and production Nginx.
- Conventional commits: `feat:`, `fix:`, `chore:`, `docs:`.
- **Supervisor and admin screens load lazily, out of the precache.** Dashboard, reviews, duplicates, conflicts, admin and the access log are `React.lazy` chunks named after their files (`DashboardScreen-*`, `AdminScreen-*`, ...), loaded from `App.jsx` through `components/LazyScreen.jsx` and cached at runtime under `setu-screens` by the charts' JS/CSS-only rule; the charts load lazily inside the dashboard. A new supervisor-only screen goes in `SUPERVISOR_SCREENS` and `SCREEN_CHUNK_URL` in `vite.config.js`. List only chunks named after a lazy screen, never a shared chunk the bundler names after a module. The build fails (`checkLazyChunks`) if the shell imports a listed chunk, a runtime pattern misses one, or a listed name produces none. `client/test/lazyChunks.test.js` fails if anything else imports these modules statically.
- Comment the **why**, not the what.
- **Never call `crypto.subtle` outside `client/src/crypto/cipher.js`**, and never write a sealed field (`SEALED_FIELDS`) except through `client/src/db/sealed.js`.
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
- **Unsent work is never overwritten or dropped by sync, with ONE exception: a record whose household withdrew consent.** Its answers are what the household asked to have destroyed, the server has destroyed its own copies, and any push of it is refused. So the phone hard-deletes the row, its unsent edits (whoever made them), its conflict and notice copies, and its review (`client/src/records/consentPurge.js`). Nothing else may delete unsent work. The purge leaves the device id alone, which the device-id rule below allows only because a withdrawn record is never meant to come back: its tombstone carries the nil device id, so no pull leaves it out, and it is purged again whenever it arrives.
- **Sync order is push, then pull.** Pulling first returns stale versions of rows the device is about to overwrite. The pull is three feeds read in one window `(since, until]` under one scope key: resolutions, then reviews, then record pages. **The cursor moves only after all three.** A feed that saved its own cursor could move past rows another feed never delivered.
- **A pull leaves out the rows this install wrote last.** The device sends its device id on `GET /api/sync/pull`, and the server skips rows whose `device_id` matches, because that install already holds them (otherwise every push came back once as a wasted download). This is safe only while **an install's device id never outlives its records**: `removeAccountFromDevice()` clears both together, and anything else that deletes local records must remove the device id too. The consent purge is the one exception, for the reason given above.
- **`authCache` holds exactly one row** — the person signed in on this device. Never cache another user's hash, verifier, password-wrapped key or tokens. `keyring` may hold a row per user, because a recovery-wrapped key cannot be opened on the phone.
- **The data key exists only in memory** (`crypto/keySession.js`), as a non-extractable CryptoKey. Nothing writes it, or anything opened with it, to any storage. A locked app reads no record and reaches no server.
- **Unsent work sealed with another user's key is theirs.** No sync, migration or refetch of another user rewrites it; only the consent purge deletes it.
- The client decides what to *render*; the server decides what is *allowed*. Always re-check roles from the verified JWT, never from anything the client sends. Privileged online routes (`/api/conflicts`, `/api/reviews`, `/api/records/:id/review`, `/api/records/:id/reveal`, `/api/records/:id/withdraw-consent`, `/api/export/sensitive/*`, `/api/admin`) also re-check active and role in the database with `requireLiveRole`.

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
- Reassigning a worker does not remove the old area's records from their phone. The list hides them, but IndexedDB keeps them (encrypted), so a lost phone whose password is guessed, or one taken while unlocked, still exposes the old area until the account is removed.
- A worker moved to another area has pending edits to old-area records refused as `forbidden` (and hidden from their list), and never receives resolutions for conflicts they raised there; such a row stays locked, hidden, on their phone. Captures made before the move but pushed after it are filed under the NEW area.
- There is no way to move a household between areas. Changing `records.area_id` by hand does not move `updated_at`, so devices in the new area never receive the record and devices in the old one keep their copy.
- Records created before migration 004 keep `area_id` and `updated_by` NULL (visible to their creator and supervisors only; last editor shown as "not recorded"). They are deliberately not backfilled.
- A field worker's pull uses `area_id = ? OR (area_id IS NULL AND created_by = ?)`, which MySQL answers with a filesort. Fine at village size; split into a `UNION ALL` if an area reaches tens of thousands of rows.
- `npm run demo:reset` hard-deletes records, conflicts, reviews and refresh tokens in **every** organisation in the database. Its only guard is refusing to run with `NODE_ENV=production`.

Sync
- Idempotency remembers one writer: `records.device_id` holds only the last accepted device, so a retry that outlives another device's edit is filed as a false conflict instead of a replay. Area sharing makes this likelier: several phones now write the same records.
- `PULL_COMMIT_LAG_MS` (1s) is a judgement, not a proof: a push or resolve transaction held open longer can commit below a cursor already handed out, and that row is never delivered.
- Tombstones are never pruned, on the server or on any device that pulled them.
- Supervisors and admins pull the whole organisation onto one device, so one lost supervisor phone, if taken unlocked or its password guessed, exposes every household's non-sensitive answers (sensitive ones arrive masked). A field worker's phone exposes their whole area that way, not only their own captures, in full. At rest the answers are encrypted.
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
- The removed payload is kept in `duplicate_flags.removed_payload`. There is no restore button: undoing a removal means an admin copying it back by hand. If the removed record's household later withdraws consent, that payload is emptied too.

Consent
- **Deploy order:** apply migration 012, start the new server, then ship the client. **Publish a consent-required form version only once every phone runs the new client.** An older build captures on it without asking and without a consent block, and its push is REJECTed `consent_missing`, which is final. The household was never asked, so the record cannot be fixed on the phone.
- Consent is recorded as "verbal", a tap by the worker. Nothing proves the household heard the statement. `capturedAt` is the phone's clock.
- Withdrawal reaches a phone only through a pull in that phone's scope or a refused push. A worker moved out of the record's area keeps their hidden copy until the account is removed from the phone. A phone that never syncs again keeps it forever.
- Records captured before a version required consent, or on a version that never did, have `consent` NULL and can still be withdrawn. Withdrawal does not need a consent block.
- A withdrawal reason is free text kept in `consent_events`, on purpose. The screen says not to write the household's details in it; nothing enforces that.
- Withdrawal is irreversible: no restore, not even by hand. The answers are gone from every table the server keeps. Backups and logs outside the database are not touched.
- `bench/lib/device.js` and `docs/evaluation.md` do not model consent or the purge: the bench pushes no consent block and its forms never require one.

Masking
- **Deploy order for masked sync:** ship the server, then the client. An older supervisor client against the new server holds masks with no read-only fields: a masked text answer saves and is put back by the server, but a masked number, date, location or choice fails the phone's own check, so that supervisor cannot save an edit to such a record until updated.
- A supervisor's or admin's phone still holds whole answers in its **unsent** work (their own captures and edits not yet accepted, and the conflicted rows they hold): sync never touches unsent rows. After the next accepted push the row is replaced by the masked echo.
- A phone shared between a supervisor and a field worker swaps its rows' shape each time it changes hands, at the cost of one full pull of the incoming user's scope. Until the worker syncs, their area's sensitive answers show as masks (read-only) on that phone.
- A supervisor or admin cannot change a sensitive answer from the phone at all, even one they can reveal online. There is no online edit either.
- On a supervisor's phone, everything that reads answers sees masks: local search by name, the "possible duplicate" check before saving (a masked phone or name never matches), and Visits due when the follow-up date is sensitive. The server still flags duplicates after the push.
- A real answer shaped exactly like a mask (a text field answered "S•••", a choice option "•••") is read as a mask: on an update it means "unchanged", on an insert the record is refused `sensitive_masked`.
- `bench/lib/device.js` and `docs/evaluation.md` do not model masked sync: the bench's devices are field workers on forms with no sensitive fields.
- Device masking is a screen courtesy, not a control. A worker's phone holds full values, and its reveal is not logged.
- Reveal answers the record's current value only. On the conflict screen the worker's losing copy and a replaced version show masked with no Reveal, so a supervisor merging sensitive answers chooses a side by `sensitiveDiffers` alone.
- The reveal rate limit is in memory and per process, like the login limiter. A restart forgets it, and several processes would each allow their own 30. Refusals for a missing record or an unmarked field still count.
- The access log is append-only only by convention: nothing in the database stops an admin with SQL access from editing it. It records field keys and reasons, never values. A reveal or export whose request failed after the log write is still logged.
- An unmasked export is the organisation's sensitive data in a file the app no longer controls. The log says who exported which form and why.
- Masking a location to 2 decimals leaves about 1 km. In a small village that can still identify a household.
- The supervisor screens share a small `RevealField-*` chunk (about 3 kB) that the bundler names after a module, so it is precached on every phone (see Conventions).

Encrypted storage
- **Deploy order:** set `RECOVERY_MASTER_KEY` (the server refuses to boot in production without it), apply migration 013, start the new server, then ship the client. Never change the master key once phones are in use: every stored recovery key becomes unreadable, and a phone reset afterwards cannot get its data back.
- The server still sends the bcrypt `offlineHash` at login, only so older builds keep signing in offline until they update. The new client ignores it. Drop it, and its half-second bcrypt per login, once every phone runs the new client.
- No WebCrypto means no app: plain-http LAN testing is gone. Use localhost, the HTTPS tunnel, or Chrome's "Insecure origins treated as secure" flag on a test phone.
- The password-wrapped key and the offline verifier are on the phone, so a thief can guess passwords offline. PBKDF2 at 600,000 iterations slows each guess, but a weak password stays weak. An unlock costs about 0.12 s in Node on a desktop; on a low-end phone it is several times that (not measured on a phone).
- A server breach plus a stolen phone opens that phone: the recovery key and its master key are both server-side. A database dump alone does not, because the master key lives in the environment.
- The DEK is never rotated. A password change re-wraps it, and a compromised DEK means re-registering the phone (Remove account, sign in again).
- **A key can be lost.** A row from before encryption gets its key at an offline unlock, and its recovery wrapping only at the next online sign-in. If an admin resets the password before then, or the recovery key cannot be read, the next online sign-in makes a new key (`outcome: "replaced"`). Synced rows come back with the next pull. Unsent rows sealed with the lost key cannot be opened or sent; the sync counts them as `unreadable`.
- On a shared phone, the incoming user does not see records another user's sync brought until their own first sync, which re-reads their whole scope. Until then those records are missing from their list, search, Visits due and the local duplicate check.
- Another user's unsent work from before the upgrade stays plaintext until that user unlocks (it is theirs to seal), so a phone's pass is not "everything sealed" until each such user has signed in.
- A resolution notice on a row sealed for someone else stays theirs: a different user on that phone is not shown it.
- The opened cache holds every one of the user's records in memory while unlocked, which costs about 1.3 s of decryption for 10,000 records in Node (`client/scripts/measureUnlock.js`). An unlocked app is outside the threat model.
- Auto-lock unmounts the record screens, so a half-filled form is lost after 15 minutes idle.
- Ids, areas, form types, short codes, sync states and timestamps stay plaintext. They show how many households a phone holds and when they were visited, but no answers. `authCache` keeps the signed-in user's own phone number and name in the clear, for offline sign-in.
- `bench/lib/device.js` keeps records in a Map and does not model encryption. Encryption is device-side only and changes nothing on the wire, so E1–E7 still describe the protocol. The bench only had to pass a `RECOVERY_MASTER_KEY` to the server it starts.
- Tests open Dexie on `fake-indexeddb` (a client devDependency). It rejects Dexie's shared `maxKey` array used twice in one key, which browsers accept, so `client/test/helpers/fakeSetu.js` returns a fresh one each time. Tests only.

Photos
- **Deploy order:** apply migration 014, set `ATTACHMENT_DIR` (and back it up with the database), start the new server, then ship the client. **Publish a form version with a photo question only once every phone runs the new client**: an older build draws an unknown field type as a disabled box, so it saves the record without photos, and cannot save at all when the photo question is required.
- **Restoring a removed duplicate by hand loses its photos.** `duplicate_flags.removed_payload` still names the photo ids, but the rows and files were deleted with the record; copying the payload back brings the answers and a placeholder where each photo was.
- The upload rate limit (900 requests per 15 minutes) is in memory and per process, like the login limiter: a restart forgets it, and several processes would each allow their own. The daily byte cap is read from the database and holds regardless.
- Decoding a 12 MP photo takes about 48 MB of memory (4000 × 3000 × 4 bytes) for the bitmap while it is compressed. A low-end phone that cannot spare it throws, the screen says the photo could not be saved, and the rest of the form is untouched. Not measured on a phone.
- EXIF stripping is by construction (a canvas has no metadata to copy), checked only on canvas-made test images, not on a real camera file with GPS tags.
- Compression has been measured only on synthetic 12 MP images in desktop Chromium (WebP 119–148 KB, JPEG fallback 208–251 KB, under half a second each). Real photos and phone CPUs will differ.
- A photo removed from a record stays on the server: rows and files are deleted only with the record (withdrawal, duplicate removal). It is no longer served, because viewing requires the record to name it.
- A photo is accepted only from the account that uploaded it. On a shared phone, one worker cannot send another's unsent photos, as with their unsent records.
- Viewing a colleague's photo needs the network once per phone; the cached copy then counts against that phone's 50 MB cap. A phone with less free storage than that fails to keep a copy (it is still shown) and says nothing.
- `bench/lib/device.js` and `docs/evaluation.md` do not model photos: no uploads, no `retry` outcome, and the bench's forms have no photo questions. E1–E7 describe record sync only.

## Working style

- Verify the previous step's files exist before building on them. Stop and report if something is missing.
- Show the diff. Do not commit unless asked.
- Say what you think is risky or wrong about a design instead of just building it.