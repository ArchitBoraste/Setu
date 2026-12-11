// Every word a push notification can say.
//
// THE RULE: NO HOUSEHOLD DATA. A notification passes through the browser's
// push service (Google, Apple, Mozilla, Microsoft) and lands on a lock screen
// anyone holding the phone can read. The message body is encrypted to the
// browser, so the service cannot read it, but the lock screen shows it. So a
// notice never says a name, a short code, an answer, a place, a remark, or a
// staff member's name: only a kind and a count. It tells the worker that
// something is waiting, and the app, unlocked, shows what.
//
// That rule is enforced by construction: renderNotification() takes nothing
// but integer counts by kind, and every sentence below is fixed text around a
// number. server/test/pushTemplates.test.js feeds it names, codes, Devanagari
// and coordinates and checks none of them comes out.
//
// The `screen` is where tapping opens the app. It is a screen's name from a
// fixed list, never an id: the URL it becomes is visible in the browser's
// history. client/public/push-sw.js maps the same names.
//
// No imports, so this is tested without .env or a database.

export const PUSH_KIND = Object.freeze({
  // Field workers.
  SENT_BACK: "sent_back",
  CONFLICT_RESOLVED: "conflict_resolved",
  DUPLICATE_REMOVED: "duplicate_removed",
  FORM_PUBLISHED: "form_published",
  // Sent alone to one install by the daily check; the count is days.
  SYNC_STALE: "sync_stale",
  // Supervisors and admins, as an hourly digest.
  CONFLICTS_OPEN: "conflicts_open",
  REVIEWS_WAITING: "reviews_waiting",
  DUPLICATES_FLAGGED: "duplicates_flagged",
});

export const SCREEN = Object.freeze({
  RECORDS: "records",
  NEEDS_FIXING: "needs-fixing",
  REVIEWS: "reviews",
  CONFLICTS: "conflicts",
  DUPLICATES: "duplicates",
});

// Supervisor kinds wait for the hourly digest; the rest go out within the
// coalescing window.
export const DIGEST_KINDS = Object.freeze(
  new Set([PUSH_KIND.CONFLICTS_OPEN, PUSH_KIND.REVIEWS_WAITING, PUSH_KIND.DUPLICATES_FLAGGED])
);

const plural = (n, one, many) => (n === 1 ? one : many);

// In the order a merged notice lists them, most pressing first. The first
// kind present also decides the screen a tap opens.
const TEMPLATES = [
  {
    kind: PUSH_KIND.SENT_BACK,
    screen: SCREEN.NEEDS_FIXING,
    line: (n) => `${n} ${plural(n, "record was", "records were")} sent back for fixing`,
  },
  {
    kind: PUSH_KIND.CONFLICTS_OPEN,
    screen: SCREEN.CONFLICTS,
    line: (n) => `${n} new ${plural(n, "conflict", "conflicts")} to resolve`,
  },
  {
    kind: PUSH_KIND.REVIEWS_WAITING,
    screen: SCREEN.REVIEWS,
    line: (n) => `${n} ${plural(n, "record", "records")} waiting for your review`,
  },
  {
    kind: PUSH_KIND.DUPLICATES_FLAGGED,
    screen: SCREEN.DUPLICATES,
    line: (n) => `${n} new possible ${plural(n, "duplicate", "duplicates")}`,
  },
  {
    kind: PUSH_KIND.CONFLICT_RESOLVED,
    screen: SCREEN.RECORDS,
    line: (n) => `A supervisor resolved ${n} ${plural(n, "conflict", "conflicts")} on your records`,
  },
  {
    kind: PUSH_KIND.DUPLICATE_REMOVED,
    screen: SCREEN.RECORDS,
    line: (n) => `${n} duplicate ${plural(n, "record was", "records were")} removed by a supervisor`,
  },
  {
    kind: PUSH_KIND.FORM_PUBLISHED,
    screen: SCREEN.RECORDS,
    line: (n) => (n === 1 ? "A new form version is ready" : `${n} new form versions are ready`),
  },
  {
    kind: PUSH_KIND.SYNC_STALE,
    screen: SCREEN.RECORDS,
    line: (n) => `Setu has not synced on this phone for ${n} ${plural(n, "day", "days")}`,
  },
];

export const KNOWN_KINDS = Object.freeze(new Set(TEMPLATES.map((t) => t.kind)));

// A count is shown as a number and nothing else; anything that is not a
// positive safe integer is dropped, so no caller can smuggle text in as a count.
function cleanCount(value) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, 9999) : 0;
}

/**
 * The notification for some counts by kind, or null when there is nothing to
 * say. { title, body, tag, screen, kinds }. Unknown kinds and non-integer
 * counts are ignored.
 *
 * `tag` lets the phone replace an unread Setu notice with the newer one
 * instead of stacking them; digests have their own so an hourly digest does
 * not wipe a worker notice the same person has not read.
 */
export function renderNotification(counts) {
  const present = TEMPLATES.map((t) => ({ t, n: cleanCount(counts?.[t.kind]) })).filter((x) => x.n > 0);
  if (present.length === 0) return null;

  const lines = present.map(({ t, n }) => t.line(n));
  const allDigest = present.every(({ t }) => DIGEST_KINDS.has(t.kind));
  return {
    title: "Setu",
    body: `${lines.join(". ")}. Open Setu to see it.`,
    tag: allDigest ? "setu-digest" : "setu-updates",
    screen: present[0].t.screen,
    kinds: present.map(({ t }) => t.kind),
  };
}

/** The JSON that is encrypted and sent: what the service worker reads. */
export function pushPayload(notification) {
  return {
    v: 1,
    title: notification.title,
    body: notification.body,
    tag: notification.tag,
    screen: notification.screen,
  };
}
