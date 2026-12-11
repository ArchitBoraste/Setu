import { lazy, useCallback, useEffect, useRef, useState } from "react";
import LazyScreen from "../components/LazyScreen.jsx";
import SyncStatusBanner from "./SyncStatusBanner.jsx";
import { lookupCode } from "../scan/scanRules.js";
import { areaNameFor, readAreaDirectory } from "../maps/packCache.js";
import {
  SYNC_STATE,
  countPendingRecords,
  countUnsyncedOnDevice,
  createRecord,
  dismissResolutionNotice,
  listRecords,
  reviewsFor,
  softDeleteRecord,
  updateRecord,
} from "./recordService.js";
import {
  REVIEW_BADGE,
  REVIEW_BADGE_LABEL,
  REVIEW_DECISION,
  needsFixing,
  reviewBadge,
} from "../reviews/reviewRules.js";
import {
  SYNC_EVENT,
  getLastSyncAt,
  runSync,
  startSyncOnReconnect,
} from "../sync/syncEngine.js";
import { getCachedUser } from "../auth/authService.js";
import { shortTime } from "../lib/time.js";
import CompareGrid from "../components/CompareGrid.jsx";
import AnswerValue from "../forms/AnswerValue.jsx";
import FormFields from "../forms/FormFields.jsx";
import { FORMS_UPDATED_EVENT, loadCatalog } from "../forms/formStore.js";
import {
  checkAnswers,
  chooseDefinition,
  emptyValues,
  findDefinition,
  isPristine,
  recordTitle,
  summarise,
  toFormValues,
  toPayload,
} from "../forms/formRules.js";
import { isLocationAnswer } from "../forms/location.js";
import { newUuid } from "../lib/device.js";
import PhotoThumbs from "../photos/PhotoThumbs.jsx";
import { discardUnsavedPhotos } from "../photos/photoStore.js";
import { isPhotoList } from "../photos/photoRules.js";
import { EDIT_BLOCK, editBlockReason, seesWholeOrganisation } from "./scope.js";
import { recordMatchesSearch } from "./recordSearch.js";
import { describeDuplicate, findLikelyDuplicates } from "../duplicates/localDuplicates.js";
import { VISIT_GROUP, VISIT_GROUPS, localDateKey, visitsDue } from "./visitsDue.js";
import ConsentPrompt from "../consent/ConsentPrompt.jsx";
import { consentRequired } from "../consent/consentRules.js";
import { deviceSensitiveFields, maskedRecordView } from "../masking/deviceMasking.js";
import { sensitiveFieldsOf } from "../masking/maskRules.js";
import {
  lockedAnswers,
  lockedDisplay,
  withLockedAnswers,
  withoutLockedFields,
} from "../masking/lockedAnswers.js";

// Loaded when first used, so none of them is in the app shell: the scanner
// (and, on phones without a native detector, its decoder), the printable card
// with its QR encoder, and the map with Leaflet. The scanner and the card are
// fetched in the background after an online sign-in (scan/warmFieldChunks.js),
// so they open offline the first time they are needed; the map must be opened
// once online and says so. vite.config.js keeps all three out of the precache
// and caches them at runtime; client/test/lazyChunks.test.js holds the line.
const ScanScreen = lazy(() => import("../scan/ScanScreen.jsx"));
const HouseholdCard = lazy(() => import("./HouseholdCard.jsx"));
const MapScreen = lazy(() => import("../maps/MapScreen.jsx"));

// Temporary capture screen, drawn from the published form definitions this
// device holds (see forms/formRules.js for which one is used when):
//
//   a NEW record    uses the latest version of the form;
//   an EDIT         uses the record's own version, so an old record keeps the
//                   fields it was captured with and stays valid.
//
// Everything here reads IndexedDB. Forms arrive with sign-in and sync; with
// none downloaded yet, the built-in version 1 is used, so a first start
// offline can still capture.

// Every form put on screen gets a new id, used as the React key of its
// questions, so they are mounted afresh rather than reused. A GPS request can
// take twenty seconds; one still in flight when the worker saves, cancels or
// opens another record belongs to the form that asked, and remounting is what
// makes its answer land nowhere instead of in the next household's record
// (see LocationField.jsx).
let lastFormId = 0;
const nextFormId = () => (lastFormId += 1);

/**
 * The form on screen: which definition it is drawn from, what has been typed,
 * and which record it edits (null for a new one). One object, so a single
 * state update decides all three together — see adoptLatestForm.
 *
 * `consent` is the household's answer for this new record: null until asked,
 * "given" once the worker taps "Consent given (verbal)". A refusal resets the
 * form, so there is no "refused" state to carry. Only a version that requires
 * consent asks (consent/consentRules.js); an edit never does.
 */
function freshForm(catalog) {
  const choice = chooseDefinition({ catalog });
  const definition = choice.definition ?? null;
  return {
    definition,
    values: definition ? emptyValues(definition) : {},
    editingId: null,
    builtin: Boolean(choice.builtin),
    formId: nextFormId(),
    // The id the new record will have, minted when the form opens rather than
    // at save: a photo is stored as it is taken, and belongs to its record
    // from then on (photos/photoStore.js). An edit uses the record's own id.
    recordId: newUuid(),
    consent: null,
    // Sensitive answers read-only in an edit (masking/lockedAnswers.js):
    // key -> { value the row holds, text shown }. None on a new record.
    locked: new Map(),
  };
}

/** Whether the form on screen still has to ask the household first. */
function awaitingConsent(form) {
  return !form.editingId && consentRequired(form.definition) && form.consent !== "given";
}

/**
 * The form to show after the catalog changed. A newly downloaded version
 * replaces the one on screen only while nothing has been typed into it and no
 * record is being edited: swapping fields under a worker mid-capture would
 * move or drop what they entered.
 */
function adoptLatestForm(current, catalog) {
  if (current.definition && (current.editingId || !isPristine(current.values))) return current;
  const next = freshForm(catalog);
  // Consent was given to THIS version's statement: kept across a refresh that
  // leaves the version on screen as it was, asked again for a new one.
  const sameVersion =
    current.definition?.formType === next.definition?.formType &&
    current.definition?.version === next.definition?.version;
  return current.consent && sameVersion ? { ...next, consent: current.consent } : next;
}

// The side-by-side diff lives in ../components/CompareGrid.jsx, shared with
// the supervisor's screen; labels come from each record's own definition.

const BADGE_COLOURS = {
  [SYNC_STATE.SYNCED]: "seagreen",
  [SYNC_STATE.CONFLICT]: "crimson",
  [SYNC_STATE.REJECTED]: "#7f1d1d",
  [SYNC_STATE.PENDING]: "#b45309",
};

// The review badge sits beside the sync badge and says something else: not
// whether the server has the record, but what a supervisor made of it. Its
// own colours, and always its words, so the two are never read as one.
const REVIEW_BADGE_COLOURS = {
  [REVIEW_BADGE.APPROVED]: "#15803d",
  [REVIEW_BADGE.REJECTED]: "#b91c1c",
  [REVIEW_BADGE.PENDING]: "#475569",
  [REVIEW_BADGE.EDITED]: "#6d28d9",
};

// REFUSED is the server's refusal of a push (sync state "rejected"), apart
// from NEEDS_FIXING, a supervisor's review decision. The sync banner opens it.
const LIST_FILTER = { ALL: "all", NEEDS_FIXING: "needs_fixing", REFUSED: "refused" };

const styles = {
  section: { marginTop: "2rem", borderTop: "1px solid #ddd", paddingTop: "1rem" },
  row: { borderBottom: "1px solid #eee", padding: "0.5rem 0" },
  // The household's short code: what a worker writes on the card and reads
  // back over the phone, so monospace and first on the line.
  code: { fontFamily: "ui-monospace, monospace", fontWeight: 700, letterSpacing: "0.03em" },
  search: { display: "block", width: "100%", maxWidth: 360, padding: "0.4rem", margin: "0.5rem 0" },
  searchBar: { display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center" },
  focusBar: {
    padding: "0.4rem 0.75rem",
    borderRadius: 4,
    fontSize: 14,
    border: "1px solid #0f766e",
    background: "#f0fdfa",
    color: "#111",
    margin: "0.5rem 0",
  },
  badge: (state) => ({
    display: "inline-block",
    padding: "0.1rem 0.5rem",
    borderRadius: 999,
    fontSize: 12,
    color: "#fff",
    background: BADGE_COLOURS[state] ?? "#666",
  }),
  reviewBadge: (badge) => ({
    display: "inline-block",
    padding: "0.1rem 0.5rem",
    borderRadius: 999,
    fontSize: 12,
    color: "#fff",
    background: REVIEW_BADGE_COLOURS[badge] ?? "#666",
  }),
  // A rejection is the one review a worker has to act on, so it gets a box of
  // its own, like a resolution notice, rather than a line among the rest.
  sentBack: {
    padding: "0.5rem 0.75rem",
    borderRadius: 4,
    fontSize: 14,
    border: "1px solid #b91c1c",
    background: "#fef2f2",
    color: "#111",
    marginTop: "0.5rem",
  },
  // Remarks are plain text as the supervisor typed them, line breaks and all.
  // React renders them as text; this only keeps their lines.
  remarks: { whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "0.35rem 0" },
  error: { color: "crimson" },
  muted: { color: "#666", fontSize: 14 },
  // A small inline toggle beside a record's summary, not a full button.
  linkButton: { fontSize: 13, padding: "0 0.4rem" },
  syncBar: {
    display: "flex",
    alignItems: "center",
    gap: "0.5rem",
    flexWrap: "wrap",
    margin: "0.5rem 0",
  },
  notice: (tone) => ({
    padding: "0.5rem 0.75rem",
    borderRadius: 4,
    fontSize: 14,
    border: `1px solid ${tone === "warn" ? "#b45309" : "#ccc"}`,
    background: tone === "warn" ? "#fffbeb" : "#f6f6f6",
    // Dark text on the light tint, always. Without it a dark colour scheme
    // drew light text on this pale box, and the line that says a record was
    // sent back for fixing was nearly unreadable.
    color: "#111",
  }),
  resolved: {
    padding: "0.5rem 0.75rem",
    borderRadius: 4,
    fontSize: 14,
    border: "1px solid #0369a1",
    background: "#f0f9ff",
    color: "#111",
    marginTop: "0.5rem",
  },
  // The row's own text colour, not a fixed grey: a fixed dark grey all but
  // vanished under a dark colour scheme.
  location: { display: "block", fontSize: 14 },
  tabs: { display: "flex", gap: "0.5rem", margin: "1rem 0 0.5rem" },
  tab: (current) => ({ fontWeight: current ? 700 : 400 }),
  countBadge: (urgent) => ({
    display: "inline-block",
    minWidth: "1.25rem",
    marginLeft: "0.35rem",
    padding: "0 0.35rem",
    borderRadius: 999,
    fontSize: 12,
    lineHeight: "1.25rem",
    color: "#fff",
    background: urgent ? "#b91c1c" : "#b45309",
  }),
  groupHeading: (group) => ({
    margin: "1rem 0 0.25rem",
    color: group === VISIT_GROUP.OVERDUE ? "#b91c1c" : "inherit",
  }),
  // Explicit colours rather than the browser's button defaults, which turn
  // light-on-light under a dark colour scheme (see ConflictReviewScreen).
  visit: {
    display: "block",
    width: "100%",
    textAlign: "left",
    padding: "0.5rem",
    background: "#fff",
    color: "#111",
    border: "1px solid #ddd",
    borderRadius: 4,
    cursor: "pointer",
  },
};

// Reads only; the caller decides what to do with the result. Keeping state out
// of here is what lets the mount effect use it without setting state mid-render.
//
// The user is re-read with everything else rather than taken from a prop, so
// the rules the rows are drawn by are the ones listRecords() just applied.
async function loadRecords() {
  const [rows, pendingCount, lastSyncAt, deviceCounts, user] = await Promise.all([
    listRecords(),
    countPendingRecords(),
    getLastSyncAt(),
    countUnsyncedOnDevice(),
    getCachedUser(),
  ]);
  // Read with everything else, so the rows are always drawn with the forms
  // that were on the device when they were read — and with the reviews, for
  // exactly the rows this user may see.
  const [catalog, reviews] = await Promise.all([
    loadCatalog(user?.organizationId),
    reviewsFor(rows),
  ]);
  return { rows, pendingCount, lastSyncAt, deviceCounts, user, catalog, reviews };
}

/**
 * The form itself. noValidate, because checkAnswers is the check: it applies
 * the server's rules and puts the message under the field, in the same words
 * whichever browser the worker has.
 */
function SurveyForm({ form, problems, onChange, onSubmit, onCancel, busy }) {
  const { definition, editingId } = form;
  return (
    <form onSubmit={onSubmit} noValidate>
      <FormFields
        key={form.formId}
        definition={definition}
        values={form.values}
        problems={problems}
        onChange={onChange}
        disabled={busy}
        locked={lockedTexts(form.locked)}
        recordId={editingId ?? form.recordId}
      />

      <button type="submit" disabled={busy}>
        {editingId ? "Save changes" : "Save record"}
      </button>{" "}
      {editingId && (
        <button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      )}
    </form>
  );
}

function lockedTexts(locked) {
  if (!locked || locked.size === 0) return null;
  return new Map([...locked].map(([key, entry]) => [key, entry.display]));
}

function lockedValues(locked) {
  return new Map([...(locked ?? new Map())].map(([key, entry]) => [key, entry.value]));
}

/** The record's own form version, or null when this device does not have it. */
function definitionOf(record, catalog) {
  return findDefinition(catalog, record.formType, record.formVersion);
}

/**
 * The record's locations, one line each with a map link. Kept out of the
 * one-line summary (see summarise) because coordinates are long and say
 * nothing at a glance; a line of their own keeps the link one tap away.
 */
function LocationLines({ record, definition }) {
  const located = (definition?.fields ?? []).filter(
    (field) => field.type === "location" && isLocationAnswer(record.payload?.[field.key])
  );
  return located.map((field) => (
    <span key={field.key} style={styles.location}>
      {field.label}: <AnswerValue field={field} value={record.payload[field.key]} />
    </span>
  ));
}

/**
 * The record's photos, one line per photo question, as thumbnails. A masked
 * answer ("2 photos •••") is not a list of photos, and shows nothing here: the
 * summary line already says what is hidden.
 */
function PhotoLines({ record, definition }) {
  const answered = (definition?.fields ?? []).filter(
    (field) => field.type === "photo" && isPhotoList(record.payload?.[field.key])
  );
  return answered.map((field) => (
    <span key={field.key} style={styles.location}>
      {field.label}:{" "}
      <PhotoThumbs ids={record.payload[field.key]} recordId={record.id} fieldKey={field.key} />
    </span>
  ));
}

/**
 * Both copies of a conflicted record, side by side and read-only.
 *
 * Read-only is now literal: while this is on screen the row cannot be edited at
 * all (see assertEditable in recordService.js). What a worker must never have is
 * a red badge with nothing behind it — "conflict" means nothing to somebody who
 * cannot see what the two sides actually disagree about.
 */
function ConflictCompare({ record, catalog }) {
  const server = record.serverConflict;
  if (!server) return null;

  // Who made the server's version, when the server has said. With workers
  // sharing an area it is usually a colleague, and knowing which one is often
  // enough to explain the disagreement.
  const serverBy = server.updatedByName ? `, ${server.updatedByName}` : "";

  return (
    <CompareGrid
      leftLabel={`On this device (v${record.version})`}
      rightLabel={`On the server (v${server.version}${serverBy})`}
      left={record.payload}
      right={server.payload}
      definitions={[
        definitionOf(record, catalog),
        findDefinition(catalog, server.formType, server.formVersion),
      ]}
      extraRows={[
        ["Deleted", record.deletedAt ? "yes" : "no", server.deletedAt ? "yes" : "no"],
        ["Server saved", "—", shortTime(server.updatedAt) ?? "—"],
      ]}
    />
  );
}

// What each decision actually did to THIS worker's record, in the second person.
// "kept_client" is not a phrase anybody has to decode: the point of the sentence
// is that a person looked at both versions and chose, and which one they chose.
//
// Split by whether this worker is the one whose copy was under judgement,
// because the same decision is opposite news for the two of them. A resolution
// also reaches the worker who CAPTURED the record without having pushed the
// losing copy — "a supervisor kept your version" would simply be untrue to them,
// and a notice that tells somebody something they know to be wrong is a notice
// they stop reading.
function resolutionHeadline({ resolution, submittedByMe, submittedDeleted, restored }, record) {
  if (resolution === "merged") {
    return "A supervisor combined both versions of this record, field by field.";
  }
  if (resolution === "kept_client") {
    // Restoring is the biggest thing that can happen to a household record short
    // of deleting it, and the worker who walked there needs it named, not folded
    // into "kept your version" — which would read the same whether the household
    // came back or not.
    if (restored) {
      return submittedByMe
        ? "A supervisor kept your version and restored this household, which had been deleted on the server."
        : "A supervisor restored this household, which had been deleted, with another worker's version.";
    }
    if (!submittedByMe) {
      return "A supervisor replaced this record with another worker's version.";
    }
    // Keep-worker leaves a deleted record deleted when nobody recorded whether
    // the worker's copy was a deletion (see the closing note in
    // server/sync/conflictRules.js). "Kept your version" on its own would tell
    // the worker their household is back in the register when it is not — so
    // the answers and the deletion are named separately.
    return record.deletedAt && !submittedDeleted
      ? "A supervisor kept your answers, but the record stays deleted."
      : "A supervisor kept your version of this record.";
  }
  if (resolution === "kept_server") {
    return submittedByMe
      ? "A supervisor kept the version that was already on the server, not yours."
      : "A supervisor kept this record as it was.";
  }
  return "A supervisor resolved a disagreement about this record.";
}

/**
 * What happened to a record while it was in dispute.
 *
 * A worker whose copy lost has to be able to see three things, and this is the
 * only place any of them appear: that a supervisor changed the record, what the
 * current version now says, and — when their own answers were the ones dropped —
 * what those answers were.
 *
 * The last one is why this is not a toast. A record silently becoming something
 * else on the phone of the person who walked to that household is exactly the
 * harm this project exists to prevent, and a notice that disappears on its own
 * is barely different from no notice at all. It stays until the worker dismisses
 * it, and dismissing says what is being given up.
 */
function ResolutionNotice({ record, catalog, onDismiss, busy }) {
  const notice = record.resolvedNotice;
  if (!notice) return null;

  // Each kept copy is labelled by the form version it was captured under, when
  // the notice recorded it; older notices fall back to the record's own.
  const current = definitionOf(record, catalog);
  const versionOf = (formVersion) =>
    formVersion == null ? current : findDefinition(catalog, record.formType, formVersion);

  const discarded = notice.discardedPayload;
  // Absent on notices written before this field existed, which is why it is
  // read with ?? rather than assumed.
  const superseded = notice.supersededPayload ?? null;
  const keepsSomething = Boolean(discarded || superseded);

  return (
    <div style={styles.resolved}>
      <strong>{resolutionHeadline(notice, record)}</strong>{" "}
      <span style={styles.muted}>
        {notice.resolvedByName ? `${notice.resolvedByName}, ` : ""}
        {shortTime(notice.resolvedAt) ?? "recently"} (server time)
      </span>

      <p style={{ margin: "0.5rem 0 0" }}>
        {record.deletedAt ? (
          // Said outright, not folded into a version number. A record that a
          // decision DELETED is the case where "it now reads as v4" is the least
          // useful sentence available.
          <>
            This record has been <strong>deleted</strong> (version {record.version}).
            It stays on this list until you dismiss this notice.
          </>
        ) : (
          <>
            {notice.restored && (
              <>
                It is <strong>back in the register</strong>.{" "}
              </>
            )}
            This record now reads as version {record.version}. It is back in sync
            and you can edit it again.
          </>
        )}
      </p>

      {superseded && (
        <>
          <p style={{ margin: "0.5rem 0 0" }}>
            {/* This is the case that used to end in silence: the worker who
                captured the record, holding no unsent work, watches it become
                something else. Their earlier answers were already overwritten on
                this phone by the ordinary pull — this copy came back from the
                server, which now keeps it with the decision. */}
            Before this decision the record read as below (v{notice.supersededVersion}).
            That version was <strong>replaced</strong>. It is kept on the server
            with the record of this decision.
          </p>
          <CompareGrid
            leftLabel={`Before (v${notice.supersededVersion})`}
            rightLabel={`Now (v${record.version})`}
            left={superseded}
            right={record.payload}
            definitions={[versionOf(notice.supersededFormVersion), current]}
          />
        </>
      )}

      {discarded ? (
        <>
          <p style={{ margin: "0.5rem 0 0" }}>
            {/* Named explicitly. "Your copy was replaced" is the fact a worker
                needs; burying it under a neutral "the record was updated" is how
                somebody finds out a week later that their visit is gone. */}
            Your copy of these answers (v{notice.discardedVersion}) was{" "}
            <strong>replaced</strong>. It is shown below, and the copy you sent is
            also kept on the server with the record of this decision.
          </p>
          <CompareGrid
            leftLabel={`Your copy (v${notice.discardedVersion})`}
            rightLabel={`Now (v${record.version})`}
            left={discarded}
            right={record.payload}
            definitions={[versionOf(notice.discardedFormVersion), current]}
          />
        </>
      ) : (
        <p style={{ margin: "0.5rem 0 0" }}>
          {/* Carefully narrower than "nothing changed", which would be false:
              the record itself may well read differently now, and the lines
              above say so. What is true in every no-discard case is that this
              phone was not holding anything unsent that the decision threw
              away. */}
          Nothing you had captured but not yet sent was discarded by this
          decision.
        </p>
      )}

      <p style={{ margin: "0.5rem 0 0" }}>
        <button onClick={() => onDismiss(record)} disabled={busy}>
          {keepsSomething
            ? "Dismiss (removes the earlier version above from this phone)"
            : "Dismiss"}
        </button>
      </p>
    </div>
  );
}

/**
 * Whose record this is and whose change it carries.
 *
 * Two names, because once supervisors see everyone's rows "who captured this
 * household" and "who changed it last" are different people often enough to
 * matter. A name the server never recorded is said to be unrecorded rather
 * than left blank or guessed at.
 */
function Attribution({ record }) {
  const unsent =
    record.syncState === SYNC_STATE.PENDING || record.syncState === SYNC_STATE.REJECTED;
  return (
    <span style={styles.muted}>
      Created by {record.createdByName ?? "—"} · last change by{" "}
      {record.updatedByName ?? "not recorded"}
      {unsent && " (not yet on the server)"}
    </span>
  );
}

/** "Asha Patil, 2026-12-01 10:00 (server time)" — who decided, and when. */
function reviewedBy(review) {
  return `${review.reviewedByName ?? "a supervisor"}, ${shortTime(review.reviewedAt) ?? "recently"} (server time)`;
}

/**
 * What a supervisor made of this record, under its badge.
 *
 * A rejection is spelled out in full: who sent it back, when, about which
 * version, and the remarks exactly as typed — the remarks are the whole point,
 * a worker cannot fix "rejected". It stays on screen until the worker saves a
 * change, which is also what takes the record off the Needs fixing list; there
 * is nothing to dismiss, because the record itself is the thing still to do.
 *
 * Once the record has changed, the decision is history rather than status:
 * shown, so the worker fixing it can still read what was asked, but never as
 * the record's state, because it was about answers the record no longer holds.
 *
 * Remarks are rendered as React text. Nothing here parses them.
 */
function ReviewPanel({ record, review, badge }) {
  if (!review || badge === null || badge === REVIEW_BADGE.PENDING) return null;

  if (badge === REVIEW_BADGE.REJECTED) {
    return (
      <div style={styles.sentBack}>
        <strong>Sent back for fixing</strong>{" "}
        <span style={styles.muted}>
          by {reviewedBy(review)} · version {review.recordVersion}
        </span>
        <p style={styles.remarks}>{review.remarks ?? "No remarks were given."}</p>
        <span style={styles.muted}>
          Change the answers with Edit and save. Your fix goes back to the supervisor on
          your next sync.
        </span>
      </div>
    );
  }

  if (badge === REVIEW_BADGE.APPROVED) {
    return (
      <p style={{ ...styles.muted, margin: "0.25rem 0" }}>
        Approved by {reviewedBy(review)}.
        {review.remarks && <span style={styles.remarks}> “{review.remarks}”</span>}
      </p>
    );
  }

  // EDITED: a decision about a version this copy is not.
  const sentBack = review.decision === REVIEW_DECISION.REJECTED;
  const unsent = record.syncState === SYNC_STATE.PENDING || record.syncState === SYNC_STATE.REJECTED;
  return (
    <div style={{ ...styles.muted, margin: "0.25rem 0" }}>
      A supervisor {sentBack ? "sent back" : "approved"} version {review.recordVersion} (
      {reviewedBy(review)}). This copy has changed since, so that decision no longer applies
      to it.
      {sentBack && review.remarks && (
        <>
          {" "}
          They asked: <span style={styles.remarks}>“{review.remarks}”</span>
        </>
      )}{" "}
      {unsent
        ? "Your changes go for review after your next sync."
        : "The changed version is waiting for review."}
    </div>
  );
}

/**
 * The record's short code, or why it has none yet. A record saved before this
 * install had its prefix is numbered at the next sync, before it is sent; a
 * record an older build sent has none until the server numbers it.
 */
function ShortCode({ record }) {
  if (record.shortCode) return <span style={styles.code}>{record.shortCode}</span>;
  if (record.syncedVersion === null || record.syncedVersion === undefined) {
    return <span style={styles.muted}>(code at next sync)</span>;
  }
  return null;
}

function RecordRow({
  record: stored,
  review,
  user,
  catalog,
  sensitive,
  onEdit,
  onDelete,
  onDismiss,
  busy,
  expanded,
  onToggle,
  onPrintCard,
}) {
  // Sensitive answers are hidden on screen until tapped. Local and logged
  // nowhere: this phone holds them anyway (see masking/deviceMasking.js). Edit
  // and delete act on the stored row, never on the masked copy.
  const [revealed, setRevealed] = useState(false);
  const masked = maskedRecordView(stored, sensitive);
  const record = revealed ? stored : masked.record;

  const isConflict = record.syncState === SYNC_STATE.CONFLICT;
  const isRejected = record.syncState === SYNC_STATE.REJECTED;
  const isPending = record.syncState === SYNC_STATE.PENDING;
  // The server's copy is a tombstone while this device still holds the row.
  const serverDeleted = record.serverConflict?.deletedAt != null;
  // Held by the old pull-side lock, not yet released. See the v6 upgrade.
  const awaitingRelease = isConflict && record.legacyDeletionLock === true;
  // A colleague on this phone changed the row and has not synced it. See
  // editBlockReason in scope.js; recordService refuses the write regardless.
  const heldForOtherEditor =
    user != null && editBlockReason(record, user) === EDIT_BLOCK.OTHER_EDITOR;
  const locked = isConflict || heldForOtherEditor;
  const definition = definitionOf(record, catalog);
  const badge = reviewBadge(record, review);

  return (
    <li style={styles.row}>
      <ShortCode record={record} />{" "}
      <span style={styles.badge(record.syncState)}>{record.syncState}</span>{" "}
      {badge && (
        <>
          <span style={styles.reviewBadge(badge)}>{REVIEW_BADGE_LABEL[badge]}</span>{" "}
        </>
      )}
      {summarise(record.payload, definition)}{" "}
      <span style={styles.muted}>
        v{record.version} · form v{record.formVersion}
        {/* Said, not hidden: the row can still be read by its keys, but it
            cannot be edited until the version arrives (see handleEdit). */}
        {!definition && " (not on this phone yet — sync to download it)"}
      </span>
      {record.deletedAt && <span style={styles.muted}> · deleted</span>}
      {masked.hidden && (
        <>
          {" "}
          <button
            type="button"
            style={styles.linkButton}
            onClick={() => setRevealed((shown) => !shown)}
            aria-pressed={revealed}
          >
            {revealed ? "Hide sensitive answers" : "Show sensitive answers"}
          </button>
        </>
      )}
      <br />
      <LocationLines record={record} definition={definition} />
      <PhotoLines record={record} definition={definition} />
      <Attribution record={record} />
      <br />

      <ReviewPanel record={record} review={review} badge={badge} />

      {isConflict && (
        <p style={styles.muted}>
          {/* A deletion and an edit are not the same news. Telling a worker
              "someone changed this" when the record was actually deleted leaves
              them to discover it in the comparison grid, and the thing they most
              need to know — that their own copy is the only one left — is the
              thing the sentence omits. */}
          {serverDeleted ? (
            <>
              This record was <strong>deleted on the server</strong> while your
              changes were still on this phone. Your copy is kept.{" "}
              {awaitingRelease
                ? "On your next sync it goes to a supervisor, who decides whether the record stays deleted."
                : "It has gone to a supervisor, who decides whether the record stays deleted."}
            </>
          ) : (
            <>
              Someone else changed this record on the server before your copy
              arrived. Both versions are kept — a supervisor decides which one
              stands.
            </>
          )}{" "}
          <button onClick={() => onToggle(record.id)}>
            {expanded ? "Hide both versions" : "Compare both versions"}
          </button>
        </p>
      )}

      {isConflict && expanded && <ConflictCompare record={record} catalog={catalog} />}

      {(isPending || isRejected) && serverDeleted && (
        <p style={styles.muted}>
          {/* The one moment this used to go silent and then lock for good. The
              row is still unsent work — editable, queued — and the worker needs
              to know two things: that the record was deleted, and that their
              copy is not being thrown away but sent to someone who decides. */}
          This record was <strong>deleted on the server</strong> while your
          changes were still on this phone. Your copy is kept.{" "}
          {isPending
            ? "On your next sync it goes to a supervisor, who decides whether the record stays deleted."
            : "Once you fix it, it goes to a supervisor, who decides whether the record stays deleted."}
        </p>
      )}

      <ResolutionNotice record={record} catalog={catalog} onDismiss={onDismiss} busy={busy} />

      {isPending && record.syncError?.reason === "photo" && (
        <p style={styles.muted}>
          Not sent yet: {record.syncError.message} The record is saved on this phone.
        </p>
      )}

      {isRejected && (
        <p style={styles.muted}>
          {/* Server messages are fragments, not sentences, so the full stop is
              added here rather than in every reason string. */}
          The server refused this record: {record.syncError?.message ?? "no reason given"}.{" "}
          It is still saved on this device. Editing it will send it again.
        </p>
      )}

      {/* Disabled, not hidden, and with the reason beside them. A conflicted
          row is read-only until somebody resolves it — recordService refuses the
          write regardless of what this renders — and a button that silently
          stops working teaches a worker that the app is broken. Saying why also
          says that the record is not lost and that somebody is expected to act.
          The rule itself is in assertEditable(): editing here would put the row
          back to PENDING, push it against the same stale base, and conflict
          again, forever. */}
      <button onClick={() => onEdit(stored)} disabled={busy || locked}>
        Edit
      </button>{" "}
      <button onClick={() => onDelete(stored)} disabled={busy || locked}>
        Delete
      </button>
      {/* Only the code goes on the card, so a record without one yet (saved
          before this install had a prefix) has nothing to print until its
          next sync numbers it. */}
      {record.shortCode && !record.deletedAt && (
        <>
          {" "}
          <button onClick={() => onPrintCard(stored)}>Print household card</button>
        </>
      )}
      {isConflict && (
        <span style={styles.muted}>
          {" "}
          · locked until this is resolved
        </span>
      )}
      {heldForOtherEditor && (
        <span style={styles.muted}>
          {" "}
          · locked: {record.updatedByName ?? "someone else"} changed this on this
          phone and has not synced yet
        </span>
      )}
    </li>
  );
}

/**
 * The server's own timestamp, shown as the server wrote it — sliced by
 * shortTime(), never passed through new Date(). See lib/time.js for why
 * reparsing it would make a phone display a confident, wrong time for something
 * that happened on another machine.
 */
function lastSyncedLabel(serverSyncedAt) {
  if (!serverSyncedAt) return "Never synced";
  return `Last synced ${shortTime(serverSyncedAt)} (server time)`;
}

/**
 * Another person's unsent changes, reported separately from the current user's.
 *
 * Kept apart from the "waiting to sync" count rather than folded into it,
 * because they are not the same fact and do not have the same remedy. The
 * signed-in worker cannot send these — the sync engine pushes a change only
 * under the token of whoever made it, which is correct — so a single combined
 * number would tell them to press a button that will never clear it.
 *
 * Without this line the phone reads "0 waiting to sync" over a database holding
 * somebody else's week of visits, which is the exact state in which a device
 * gets wiped or handed on.
 */
function OtherWorkerNotice({ deviceCounts }) {
  if (!deviceCounts || deviceCounts.others === 0) return null;

  const { others, otherWorkers } = deviceCounts;
  const one = others === 1;
  // Object and subject forms are tracked separately: "sync them" but "they have
  // synced", and the two are not interchangeable.
  const them = one ? "it" : "them";
  const theyHave = one ? "it has" : "they have";

  return (
    <p style={styles.notice("warn")}>
      <strong>
        {others} {one ? "record" : "records"} changed by{" "}
        {otherWorkers === 1 ? "another worker" : `${otherWorkers} other workers`}{" "}
        {one ? "is" : "are"} also on this phone, still unsent.
      </strong>{" "}
      Only the person who made those changes can sync {them}, after signing in
      here. Do not wipe or hand on this phone until {theyHave} synced.
    </p>
  );
}

// Says whose records the list holds, because it is no longer always "yours".
function listHeading(user, count) {
  if (seesWholeOrganisation(user)) return `Records in your organisation (${count})`;
  if (user?.areaName) return `Records in ${user.areaName} (${count})`;
  // A worker with no area sees only what they captured themselves.
  return `Your records (${count})`;
}

function visitsHeading(user) {
  if (seesWholeOrganisation(user)) return "Visits due in your organisation";
  if (user?.areaName) return `Visits due in ${user.areaName}`;
  return "Your visits due";
}

const TAB = { RECORDS: "records", VISITS: "visits", MAP: "map" };

/**
 * Records with a follow-up date, grouped by when the visit is due. Built from
 * the same rows and forms as the record list, so it is exactly as offline as
 * the list is: nothing here asks the server anything.
 */
// A visit's title with its sensitive answers hidden, as the record list
// shows it. Opening the visit opens the record for editing, answers and all.
function visitTitle(item, catalog, sensitive) {
  const { record, hidden } = maskedRecordView(item.record, sensitive);
  return hidden ? recordTitle(record.payload, definitionOf(record, catalog)) : item.title;
}

function VisitsDueList({ due, user, catalog, sensitive, busy, onOpen }) {
  return (
    <>
      <h3>{visitsHeading(user)}</h3>
      <p style={styles.muted}>
        By this phone&apos;s calendar. A record is listed when its form version has a
        follow-up date and that date is filled in. Tap one to open it.
      </p>
      {due.total === 0 ? (
        <p style={styles.muted}>No visits scheduled.</p>
      ) : (
        VISIT_GROUPS.map(({ id, label }) => {
          const items = due.groups[id];
          if (items.length === 0) return null;
          return (
            <section key={id}>
              <h4 style={styles.groupHeading(id)}>
                {label} ({items.length})
              </h4>
              <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
                {items.map((item) => (
                  <li key={item.record.id} style={{ marginBottom: "0.35rem" }}>
                    <button
                      type="button"
                      style={styles.visit}
                      onClick={() => onOpen(item.record)}
                      disabled={busy || Boolean(item.locked)}
                    >
                      <strong>{visitTitle(item, catalog, sensitive)}</strong> · {item.dueDate}{" "}
                      <span style={styles.muted}>({item.label})</span>
                    </button>
                    {/* Disabled with the reason beside it, as in the record
                        list: the visit is still due, but this row cannot be
                        changed on this phone until the lock clears. */}
                    {item.locked === EDIT_BLOCK.CONFLICT && (
                      <span style={styles.muted}>
                        Locked until a supervisor resolves a conflict about it.
                      </span>
                    )}
                    {item.locked === EDIT_BLOCK.OTHER_EDITOR && (
                      <span style={styles.muted}>
                        Locked: {item.record.updatedByName ?? "someone else"} changed this on
                        this phone and has not synced yet.
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          );
        })
      )}
    </>
  );
}

/**
 * Records a supervisor sent back in the sync that just finished, said apart
 * from the line of counts and with a way straight to them — the same reason a
 * resolved conflict gets its own words: a record somebody has to go back to a
 * household about is not one more number in a row of them.
 */
function SentBackNotice({ summary, onShow }) {
  const count = summary?.rejectionsToFix ?? 0;
  if (count === 0) return null;
  return (
    <p style={styles.notice("warn")}>
      <strong>
        A supervisor sent back {count} {count === 1 ? "record" : "records"} for fixing.
      </strong>{" "}
      The remarks say what to change.{" "}
      <button type="button" onClick={onShow}>
        Show {count === 1 ? "it" : "them"}
      </button>
    </p>
  );
}

function SyncNotice({ summary }) {
  if (!summary) return null;

  if (summary.locked) {
    return (
      <p style={styles.notice("warn")}>
        <strong>Setu is locked, so nothing was synced.</strong> The records on
        this phone are encrypted, and the key to them is only in memory while
        Setu is unlocked. Enter your password to unlock, then sync. Nothing was
        lost.
      </p>
    );
  }

  if (summary.needsOnlineSignIn) {
    return (
      <p style={styles.notice("warn")}>
        <strong>Sign in to sync.</strong> You signed in on this device without a
        connection, so it has no session with the server yet. Your records are
        safe and still waiting — sign out and sign in again with your password
        while you have signal, then sync.
      </p>
    );
  }

  if (summary.scopeChanged) {
    return (
      <p style={styles.notice("warn")}>
        Your area or role was changed while this sync was running. Nothing was
        lost — press <strong>Sync now</strong> again to load your new records.
      </p>
    );
  }

  if (summary.transportError) {
    return (
      <p style={styles.notice("warn")}>
        Could not reach the server: {summary.transportError}. Nothing was lost —
        every record is still waiting on this device.
      </p>
    );
  }

  const parts = [];
  if (summary.attempted > 0) parts.push(`${summary.accepted} sent`);
  if (summary.conflicts) parts.push(`${summary.conflicts} in conflict`);
  if (summary.rejected) parts.push(`${summary.rejected} refused`);
  if (summary.failed) parts.push(`${summary.failed} to retry`);
  if (summary.photosUploaded) parts.push(`${summary.photosUploaded} photo${summary.photosUploaded === 1 ? "" : "s"} uploaded`);
  if (summary.photosWaiting) parts.push(`${summary.photosWaiting} waiting for photos to upload`);
  if (summary.photoError) parts.push(`photo uploads paused: ${summary.photoError}`);

  // The pull side. `received` counts rows new to this device rather than
  // everything the window returned, because "12 received" when eleven were
  // already here reads as a problem.
  if (summary.unreadable) {
    parts.push(`${summary.unreadable} could not be opened on this phone and were not sent`);
  }
  if (summary.received) parts.push(`${summary.received} received`);
  if (summary.applied > summary.received) {
    parts.push(`${summary.applied - summary.received} updated`);
  }
  if (summary.pullConflicts) parts.push(`${summary.pullConflicts} needs review`);
  if (summary.heldBack) parts.push(`${summary.heldBack} kept local`);
  if (summary.deletedOnServer) {
    parts.push(`${summary.deletedOnServer} deleted on the server, your copy goes for review next sync`);
  }
  if (summary.legacyLocksReleased) {
    parts.push(`${summary.legacyLocksReleased} unlocked, goes for review next sync`);
  }

  // Counted apart from "received" and "updated". A record leaving conflict
  // because a person decided about it is not the same event as a record
  // arriving, and a worker who has been unable to edit a row for days is owed a
  // line that says so rather than one more number in a row of them.
  if (summary.resolutionsApplied) {
    parts.push(`${summary.resolutionsApplied} conflict resolved`);
  }
  if (summary.resolutionsNoticed) {
    parts.push(`${summary.resolutionsNoticed} changed by a supervisor`);
  }
  if (summary.rejectionsToFix) {
    parts.push(`${summary.rejectionsToFix} sent back for fixing`);
  }
  // Said once, without naming anyone: the household asked to be erased, and
  // the phone has done it.
  if (summary.purged) {
    parts.push(
      `${summary.purged} removed from this phone because the household withdrew consent`
    );
  }

  if (parts.length === 0) {
    // A sync that pushed nothing and received nothing still reached the server,
    // which is worth saying plainly — the worker pressed a button and deserves
    // an answer other than silence.
    return <p style={styles.notice()}>Up to date. Nothing to send or receive.</p>;
  }

  return <p style={styles.notice()}>{parts.join(" · ")}</p>;
}

/** What the form heading says about the version on screen. */
/**
 * "Possible duplicate of K7QM-00042 (Sunita Patil, 30 m away)", with why, and
 * the two ways on. Nothing here can stop the save.
 */
function DuplicatePrompt({ check, catalog, sensitive, busy, onOpen, onSaveAnyway }) {
  return (
    <div style={styles.notice("warn")} role="alert">
      {check.matches.map((match) => (
        <p key={match.record.id} style={{ margin: "0 0 0.5rem" }}>
          {/* The existing household's name masked like the list masks it;
              "Open existing" opens the record itself. */}
          <strong>
            {describeDuplicate(
              { ...match, record: maskedRecordView(match.record, sensitive).record },
              definitionOf(match.record, catalog)
            )}
          </strong>
          <br />
          <span>{match.reasons.join(" · ")}</span>{" "}
          <button type="button" disabled={busy} onClick={() => onOpen(match.record)}>
            Open existing
          </button>
        </p>
      ))}
      <p style={{ margin: 0 }}>
        Opening the existing record drops what you typed here. If this is a different
        household, save it.{" "}
        <button type="button" disabled={busy} onClick={onSaveAnyway}>
          Save anyway
        </button>
      </p>
    </div>
  );
}

function formCaption(form) {
  const { definition, editingId, builtin } = form;
  if (editingId) {
    // The record's own version, which may be older than the one new records
    // use. Said, so a worker missing a newer question knows why.
    return `Editing a record captured on form version ${definition.version}, with that version's questions.`;
  }
  return builtin
    ? `Form version ${definition.version}, built into the app. Sync while online to get the latest version.`
    : `Form version ${definition.version}.`;
}

export default function CaptureScreen({ onSignIn = () => {}, openRequest = null }) {
  const [catalog, setCatalog] = useState([]);
  // { definition, values, editingId, builtin, formId } — see freshForm.
  // definition is null only until the first read of the catalog.
  const [form, setForm] = useState({
    definition: null,
    values: {},
    editingId: null,
    builtin: false,
    formId: 0,
    consent: null,
  });
  const [tab, setTab] = useState(TAB.RECORDS);
  // This phone's calendar date, "YYYY-MM-DD", which Visits due groups by.
  const [today, setToday] = useState(() => localDateKey(new Date()));
  // Bumped to bring the form into view after a visit is opened from the other
  // tab; the effect below does the scrolling once the form is on screen.
  const [scrollRequest, setScrollRequest] = useState(0);
  const formTop = useRef(null);
  // Per-field problems from the last save attempt, by key.
  const [problems, setProblems] = useState({});
  // Why an edit could not be opened, said where the form is.
  const [formNotice, setFormNotice] = useState(null);
  const [records, setRecords] = useState([]);
  // recordId -> the latest supervisor review this device holds.
  const [reviews, setReviews] = useState(() => new Map());
  const [listFilter, setListFilter] = useState(LIST_FILTER.ALL);
  // What is typed in the list's search box: a short code or part of a name.
  const [search, setSearch] = useState("");
  // A new record that looks like one already on this phone, waiting for the
  // worker to choose: { payload, definition, matches }. See handleSubmit.
  const [duplicateCheck, setDuplicateCheck] = useState(null);
  const [pending, setPending] = useState(0);
  const [lastSyncAt, setLastSyncAt] = useState(null);
  const [deviceCounts, setDeviceCounts] = useState(null);
  const [user, setUser] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncSummary, setSyncSummary] = useState(null);
  const [expandedId, setExpandedId] = useState(null);
  // A record opened from a scan or a map marker: the list shows it alone until
  // "Show all records". By id, so a record not numbered yet opens too.
  const [focusId, setFocusId] = useState(null);
  const [scanning, setScanning] = useState(false);
  const [scanNotice, setScanNotice] = useState(null);
  // The household card being printed: { shortCode, areaName }.
  const [card, setCard] = useState(null);
  const [listScrollRequest, setListScrollRequest] = useState(0);
  const listTop = useRef(null);
  const searchBox = useRef(null);

  const apply = useCallback((loaded) => {
    setRecords(loaded.rows);
    setReviews(loaded.reviews);
    setPending(loaded.pendingCount);
    setLastSyncAt(loaded.lastSyncAt);
    setDeviceCounts(loaded.deviceCounts);
    setUser(loaded.user);
    setCatalog(loaded.catalog);
    setForm((current) => adoptLatestForm(current, loaded.catalog));
  }, []);

  const refresh = useCallback(async () => apply(await loadRecords()), [apply]);

  useEffect(() => {
    let cancelled = false;
    loadRecords()
      .then((loaded) => {
        if (!cancelled) apply(loaded);
      })
      .catch((err) => {
        if (!cancelled) setError(`Could not read local records: ${err.message}`);
      });
    return () => {
      cancelled = true;
    };
  }, [apply]);

  // A sync can also start without anyone pressing anything — the "online" event
  // fires wherever the worker happens to be in the app — so the list listens for
  // the result rather than only updating after its own button. Forms arrive the
  // same way, at sign-in and at the start of each sync.
  useEffect(() => {
    const stopReconnectSync = startSyncOnReconnect();

    const onSynced = (event) => {
      setSyncSummary(event.detail);
      void refresh().catch(() => {});
    };
    const onForms = () => void refresh().catch(() => {});
    window.addEventListener(SYNC_EVENT, onSynced);
    window.addEventListener(FORMS_UPDATED_EVENT, onForms);

    return () => {
      stopReconnectSync();
      window.removeEventListener(SYNC_EVENT, onSynced);
      window.removeEventListener(FORMS_UPDATED_EVENT, onForms);
    };
  }, [refresh]);

  // A phone left open overnight must not go on calling yesterday "today".
  // Checked each minute and whenever the app comes back to the foreground,
  // which on a phone is when somebody actually looks. Setting the same string
  // again does not re-render.
  useEffect(() => {
    const tick = () => setToday(localDateKey(new Date()));
    const timer = window.setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);

  useEffect(() => {
    if (scrollRequest > 0) formTop.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [scrollRequest]);

  useEffect(() => {
    if (listScrollRequest > 0) listTop.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [listScrollRequest]);

  // Every mutation follows the same shape: write to Dexie, then re-read. The
  // write itself never touches the network, so this stays instant offline.
  async function run(action) {
    setBusy(true);
    setError(null);
    // The sync notice describes a run that has now been overtaken — capturing or
    // editing a record makes "nothing waiting to sync" a lie the moment it is
    // written. Left on screen it contradicts the counter beside it, and a worker
    // reading "nothing waiting" over a queue of three has no reason to press
    // Sync again.
    setSyncSummary(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // Not routed through run(): a sync must not disable the form. A worker on a
  // slow connection should be able to keep capturing while the push is in the
  // air, which is the whole reason capture and sync are separate layers.
  const handleSync = async () => {
    setSyncing(true);
    setSyncSummary(null);
    try {
      // The SYNC_EVENT listener above applies the summary and refreshes, so
      // there is nothing to do with the returned value here.
      await runSync();
    } catch (err) {
      // runSync folds every expected failure into its summary, so reaching here
      // means something underneath broke — an unreadable database, most likely.
      // Without this the rejection escapes the click handler entirely and the
      // button just stops working with nothing on screen to say why.
      setError(`Sync could not run: ${err.message}`);
    } finally {
      setSyncing(false);
    }
  };

  // Photos taken for a form that is left without saving them (cancelled, or
  // removed and retaken before the save) are deleted from the phone; the ones
  // the saved record names stay. Never in the way: a failure only leaves a
  // photo behind, which the sync's orphan sweep deletes a day later.
  const discardPhotosOf = (current) => {
    const recordId = current?.editingId ?? current?.recordId;
    if (recordId) void discardUnsavedPhotos(recordId).catch((err) => console.warn("[photos] discard failed", err));
  };

  // The screen going away (auto-lock, sign-out, another screen) drops the
  // form unsaved, so its photos go with it. Read through a ref: the cleanup
  // must see the form as it was at unmount, not as it was at mount.
  const formAtUnmount = useRef(form);
  useEffect(() => {
    formAtUnmount.current = form;
  }, [form]);
  useEffect(
    () => () => {
      const recordId = formAtUnmount.current?.editingId ?? formAtUnmount.current?.recordId;
      if (recordId) void discardUnsavedPhotos(recordId).catch((err) => console.warn("[photos] discard failed", err));
    },
    []
  );

  const resetForm = () => {
    discardPhotosOf(form);
    setForm(freshForm(catalog));
    setProblems({});
    setDuplicateCheck(null);
  };

  const handleChange = (values) => {
    // A field the worker has just changed no longer shows the problem it had;
    // the rest stay until the next save attempt re-checks them.
    setProblems((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([key]) => values[key] === form.values[key])
      )
    );
    setForm((current) => ({ ...current, values }));
    // The question was about the answers as they were; changed answers are
    // checked again at the next save.
    setDuplicateCheck(null);
  };

  const handleSubmit = (event) => {
    event.preventDefault();
    const { definition, editingId, values } = form;
    if (!definition) return;

    // Checked here, on the phone, so a mistake is fixed at the household rather
    // than refused by the server at the next sync. The server checks again.
    // Read-only answers go back exactly as the row held them, and are not
    // checked here: a mask is no answer of its type, and the server puts its
    // own answer back in its place.
    const locked = lockedValues(form.locked);
    const payload = withLockedAnswers(toPayload(definition, values), locked);
    const found = checkAnswers(withoutLockedFields(definition, locked), payload);
    setProblems(found);
    if (Object.keys(found).length > 0) return;

    // A NEW record that looks like one on this phone: ask once, before
    // saving. Never a refusal — "Save anyway" saves exactly these answers —
    // and a check that throws is skipped, never in the way of a save.
    if (!editingId) {
      let matches = [];
      try {
        matches = findLikelyDuplicates({ payload, definition, records, catalog });
      } catch (err) {
        console.warn("[capture] duplicate check skipped", err);
      }
      if (matches.length > 0) {
        setDuplicateCheck({ payload, definition, matches });
        return;
      }
    }

    return save({ definition, editingId, payload });
  };

  const save = ({ definition, editingId, payload }) =>
    run(async () => {
      if (editingId) {
        // The record keeps its form version: updateRecord changes the payload
        // only, and the payload was built from that same version's fields.
        await updateRecord(editingId, payload);
      } else {
        await createRecord({
          // The id the photos were taken under.
          id: form.recordId,
          formType: definition.formType,
          formVersion: definition.version,
          payload,
          // The household's answer, given on this screen before the form was
          // shown. createRecord refuses a consent-required version without it.
          definition,
          consentGiven: form.consent === "given",
        });
      }
      resetForm();
    });

  // "Save anyway": the answers exactly as they were when the question was
  // asked.
  const handleSaveAnyway = () => {
    if (!duplicateCheck) return;
    const { payload, definition } = duplicateCheck;
    setDuplicateCheck(null);
    return save({ definition, editingId: null, payload });
  };

  // "Open existing": the household's record instead of a second one. What
  // was typed is dropped, which the prompt says before the button is pressed.
  const handleOpenExisting = (record) => {
    setDuplicateCheck(null);
    handleEdit(record);
    setScrollRequest((count) => count + 1);
  };

  const handleEdit = (record) => {
    const choice = chooseDefinition({ catalog, record });
    if (choice.missing) {
      // Said rather than guessed at: opening a version-3 record with another
      // version's fields would drop or mislabel what the worker recorded.
      setFormNotice(
        `This record was captured with form version ${choice.missing.version}, which is not ` +
          "on this phone yet. Sync while online to download it, then edit the record."
      );
      return;
    }
    setFormNotice(null);
    setProblems({});
    if ((form.editingId ?? form.recordId) !== record.id) discardPhotosOf(form);
    const kinds = sensitiveFieldsOf(deviceSensitiveFields(catalog), record.formType);
    const held = lockedAnswers({ definition: choice.definition, record, sensitive: kinds, user });
    setForm({
      definition: choice.definition,
      values: toFormValues(choice.definition, record.payload),
      editingId: record.id,
      recordId: record.id,
      builtin: choice.builtin,
      formId: nextFormId(),
      locked: new Map(
        [...held].map(([key, value]) => [key, { value, display: lockedDisplay(kinds.get(key), value) }])
      ),
    });
  };

  // A visit opened from the Visits due tab is edited where every edit is: on
  // the Records tab, in the form at the top.
  const handleOpenVisit = (record) => {
    handleEdit(record);
    setTab(TAB.RECORDS);
    setScrollRequest((count) => count + 1);
  };

  // A record found by a scan or a map marker: on the Records tab, alone in the
  // list, with its status, review and buttons, scrolled into view. Not opened
  // for editing: a scan at the door is as often "which household is this?" as
  // "change it", and a locked record could not be edited anyway.
  const showRecord = useCallback((recordId) => {
    setFocusId(recordId);
    setTab(TAB.RECORDS);
    setListFilter(LIST_FILTER.ALL);
    setSearch("");
    setListScrollRequest((count) => count + 1);
  }, []);

  // Looked up in the records this list already holds, which are exactly the
  // ones this user may see on this phone (scan/scanRules.js).
  const handleScanned = (code) => {
    setScanning(false);
    const outcome = lookupCode(code, records);
    if (outcome.record) {
      showRecord(outcome.record.id);
      setScanNotice({ tone: "ok", text: `Opened ${code}.` });
    } else {
      setScanNotice({ tone: "warn", text: `${code}: ${outcome.message}.` });
    }
  };

  // The search box already forgives typing (lower case, a missing dash, O for
  // 0), so typing a code by hand is just searching.
  const handleTypeInstead = () => {
    setScanning(false);
    setFocusId(null);
    setTab(TAB.RECORDS);
    window.requestAnimationFrame(() => searchBox.current?.focus());
  };

  // The area's name comes from the sign-in for the user's own area, and from
  // the area list stored by the last online sign-in for any other (a
  // supervisor's). Without either, the card leaves a line to write it on.
  const handlePrintCard = async (record) => {
    const directory = user ? await readAreaDirectory(user.organizationId).catch(() => []) : [];
    setCard({ shortCode: record.shortCode, areaName: areaNameFor(record.areaId, { user, directory }) });
  };

  const handleDelete = (record) =>
    run(async () => {
      await softDeleteRecord(record.id);
      if (form.editingId === record.id) resetForm();
    });

  const handleCancel = () => {
    setFormNotice(null);
    resetForm();
  };

  const handleConsentGiven = () => {
    setFormNotice(null);
    setForm((current) => ({ ...current, consent: "given" }));
  };

  // Nothing is saved, and nothing is kept that says this household was asked.
  // The form is fresh, so the next household is asked again.
  const handleConsentRefused = () => {
    resetForm();
    setFormNotice("Consent refused. Nothing was saved.");
  };

  // Confirmed, because on a kept_server resolution this is the last copy of the
  // worker's own answers ON THIS PHONE. It is not the last copy anywhere — the
  // pushed payload stays in record_conflicts on the server, which resolution
  // never deletes — and the wording says exactly that rather than implying a
  // destruction that is not happening, or a safety that is not there.
  const handleDismissNotice = (record) => {
    const notice = record.resolvedNotice;
    const keepsSomething = Boolean(notice?.discardedPayload || notice?.supersededPayload);
    if (
      keepsSomething &&
      !window.confirm(
        "This removes the earlier version of these answers from this phone. " +
          "It stays on the server with the record of the supervisor's decision. Dismiss?"
      )
    ) {
      return;
    }
    return run(() => dismissResolutionNotice(record.id));
  };

  const toggleExpanded = (id) => setExpandedId((current) => (current === id ? null : id));

  const showNeedsFixing = () => {
    setTab(TAB.RECORDS);
    setListFilter(LIST_FILTER.NEEDS_FIXING);
  };

  const showRefused = () => {
    setFocusId(null);
    setTab(TAB.RECORDS);
    setListFilter(LIST_FILTER.REFUSED);
    setListScrollRequest((n) => n + 1);
  };

  // A tapped notification opened the app here (App passes the screen named
  // in the URL or the service worker's message, after unlock). Adjusted
  // while rendering, once per request, as React advises for state that
  // follows a prop.
  const [handledOpen, setHandledOpen] = useState(null);
  if (openRequest && openRequest !== handledOpen) {
    setHandledOpen(openRequest);
    setFocusId(null);
    setTab(TAB.RECORDS);
    setListFilter(openRequest.screen === "needs-fixing" ? LIST_FILTER.NEEDS_FIXING : LIST_FILTER.ALL);
    setListScrollRequest((n) => n + 1);
  }

  // Worked out on every render from what is already in memory, so it changes
  // the moment a record is saved or a sync lands, and at midnight.
  const due = visitsDue({ records, catalog, user, today });

  // Which answers the list hides until tapped, from the forms on this phone.
  const sensitive = deviceSensitiveFields(catalog);

  // The same: a fix saved offline takes its record off this list at once.
  const toFix = records.filter((record) => needsFixing(record, reviews.get(record.id) ?? null));
  const refused = records.filter((record) => record.syncState === SYNC_STATE.REJECTED);
  const focused = focusId ? (records.find((record) => record.id === focusId) ?? null) : null;
  const shown = focused
    ? [focused]
    : (listFilter === LIST_FILTER.NEEDS_FIXING ? toFix : listFilter === LIST_FILTER.REFUSED ? refused : records).filter((record) =>
        recordMatchesSearch(record, search, definitionOf(record, catalog))
      );

  return (
    <div style={styles.section}>
      <h2>{form.definition?.title ?? "Household survey"}</h2>

      <div style={styles.syncBar}>
        <button onClick={handleSync} disabled={syncing}>
          {syncing ? "Syncing…" : "Sync now"}
        </button>
        <span style={styles.muted}>
          <strong>{pending}</strong> waiting to sync · {lastSyncedLabel(lastSyncAt)}
        </span>
        <button
          type="button"
          onClick={() => {
            setScanNotice(null);
            setScanning(true);
          }}
        >
          Scan household card
        </button>
      </div>

      {scanNotice && (
        <p role="status" style={styles.notice(scanNotice.tone === "ok" ? "info" : "warn")}>
          {scanNotice.text}
        </p>
      )}

      {scanning && (
        <LazyScreen title="Scan">
          <ScanScreen
            onCode={handleScanned}
            onClose={() => setScanning(false)}
            onTypeInstead={handleTypeInstead}
          />
        </LazyScreen>
      )}

      {card && (
        <LazyScreen title="Household card">
          <HouseholdCard shortCode={card.shortCode} areaName={card.areaName} onClose={() => setCard(null)} />
        </LazyScreen>
      )}

      <SyncStatusBanner
        pending={pending}
        syncing={syncing}
        onRetry={handleSync}
        onOpenRejected={showRefused}
        onSignIn={onSignIn}
      />

      <SyncNotice summary={syncSummary} />
      <SentBackNotice summary={syncSummary} onShow={showNeedsFixing} />
      <OtherWorkerNotice deviceCounts={deviceCounts} />

      {error && <p style={styles.error}>{error}</p>}

      <div style={styles.tabs}>
        <button
          type="button"
          style={styles.tab(tab === TAB.RECORDS)}
          aria-pressed={tab === TAB.RECORDS}
          onClick={() => setTab(TAB.RECORDS)}
        >
          Records
        </button>
        <button
          type="button"
          style={styles.tab(tab === TAB.VISITS)}
          aria-pressed={tab === TAB.VISITS}
          onClick={() => setTab(TAB.VISITS)}
          // Spelled out for screen readers, which would otherwise read the
          // badge as a bare number glued to the tab's name.
          aria-label={`Visits due: ${due.counts[VISIT_GROUP.OVERDUE]} overdue, ${due.counts[VISIT_GROUP.TODAY]} today`}
        >
          Visits due
          {/* Overdue and today only: the badge is "go now", and counting next
              month's visits in it would teach a worker to ignore it. Red when
              any visit is already late. */}
          {due.dueNow > 0 && (
            <span style={styles.countBadge(due.counts[VISIT_GROUP.OVERDUE] > 0)}>{due.dueNow}</span>
          )}
        </button>
        <button
          type="button"
          style={styles.tab(tab === TAB.MAP)}
          aria-pressed={tab === TAB.MAP}
          onClick={() => setTab(TAB.MAP)}
        >
          Map
        </button>
      </div>

      {tab === TAB.MAP ? (
        user ? (
          <LazyScreen title="Map">
            <MapScreen
              records={records}
              catalog={catalog}
              user={user}
              sensitive={sensitive}
              today={today}
              onOpen={showRecord}
            />
          </LazyScreen>
        ) : (
          <p style={styles.muted}>Loading…</p>
        )
      ) : tab === TAB.VISITS ? (
        <VisitsDueList
          due={due}
          user={user}
          catalog={catalog}
          sensitive={sensitive}
          busy={busy}
          onOpen={handleOpenVisit}
        />
      ) : (
        <>
          <div ref={formTop} />
          {formNotice && <p style={styles.notice("warn")}>{formNotice}</p>}

          {duplicateCheck && (
            <DuplicatePrompt
              check={duplicateCheck}
              catalog={catalog}
              sensitive={sensitive}
              busy={busy}
              onOpen={handleOpenExisting}
              onSaveAnyway={handleSaveAnyway}
            />
          )}

          {form.definition && awaitingConsent(form) ? (
            <ConsentPrompt
              definition={form.definition}
              onGiven={handleConsentGiven}
              onRefused={handleConsentRefused}
              busy={busy}
            />
          ) : form.definition ? (
            <>
              <p style={styles.muted}>{formCaption(form)}</p>
              <SurveyForm
                form={form}
                problems={problems}
                onChange={handleChange}
                onSubmit={handleSubmit}
                onCancel={handleCancel}
                busy={busy}
              />
            </>
          ) : (
            <p style={styles.muted}>Loading the form…</p>
          )}

          <h3 ref={listTop}>{listHeading(user, records.length)}</h3>

          {/* Offline like the rest of the list: built from the reviews the last
              sync brought and the records on this phone. */}
          <div style={styles.tabs}>
            <button
              type="button"
              style={styles.tab(listFilter === LIST_FILTER.ALL)}
              aria-pressed={listFilter === LIST_FILTER.ALL}
              onClick={() => setListFilter(LIST_FILTER.ALL)}
            >
              All
            </button>
            <button
              type="button"
              style={styles.tab(listFilter === LIST_FILTER.NEEDS_FIXING)}
              aria-pressed={listFilter === LIST_FILTER.NEEDS_FIXING}
              onClick={() => setListFilter(LIST_FILTER.NEEDS_FIXING)}
              aria-label={`Needs fixing: ${toFix.length}`}
            >
              Needs fixing
              {toFix.length > 0 && <span style={styles.countBadge(true)}>{toFix.length}</span>}
            </button>
            {(refused.length > 0 || listFilter === LIST_FILTER.REFUSED) && (
              <button
                type="button"
                style={styles.tab(listFilter === LIST_FILTER.REFUSED)}
                aria-pressed={listFilter === LIST_FILTER.REFUSED}
                onClick={() => setListFilter(LIST_FILTER.REFUSED)}
                aria-label={`Refused by server: ${refused.length}`}
              >
                Refused by server
                <span style={styles.countBadge(true)}>{refused.length}</span>
              </button>
            )}
          </div>

          {focused && (
            <p style={styles.focusBar}>
              Showing one record{focused.shortCode ? ` (${focused.shortCode})` : ""}.{" "}
              <button type="button" onClick={() => setFocusId(null)}>
                Show all records
              </button>
            </p>
          )}

          <input
            ref={searchBox}
            type="search"
            style={styles.search}
            value={search}
            onChange={(event) => {
              setFocusId(null);
              setSearch(event.target.value);
            }}
            placeholder="Search by code (K7QM-00042) or name"
            aria-label="Search records by short code or name"
          />

          {shown.length === 0 ? (
            <p style={styles.muted}>
              {search.trim() !== ""
                ? `No record on this phone matches "${search.trim()}".`
                : listFilter === LIST_FILTER.NEEDS_FIXING
                  ? "Nothing has been sent back for fixing."
                  : listFilter === LIST_FILTER.REFUSED
                    ? "The server has refused nothing on this phone."
                    : "Nothing captured yet."}
            </p>
          ) : (
            <ul style={{ listStyle: "none", padding: 0 }}>
              {shown.map((record) => (
                <RecordRow
                  key={record.id}
                  record={record}
                  review={reviews.get(record.id) ?? null}
                  user={user}
                  catalog={catalog}
                  sensitive={sensitive}
                  onEdit={handleEdit}
                  onDelete={handleDelete}
                  onDismiss={handleDismissNotice}
                  busy={busy}
                  expanded={expandedId === record.id}
                  onToggle={toggleExpanded}
                  onPrintCard={handlePrintCard}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
