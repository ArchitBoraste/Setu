// The reference model E3 checks the server against.
//
// INDEPENDENT ON PURPOSE: it imports nothing from server/ or client/. It is the
// push rule restated from its specification — the comment above
// record_conflicts in server/db/schema.sql and the idempotency rule as
// CLAUDE.md describes it — so a bug in the server's classifyPush() is not
// silently shared by the thing that is meant to catch it.
//
// The rule, for a push of record r from device d carrying base version b
// (null for a record never synced, read as 0), against the server's copy:
//
//   no copy       b = 0  -> insert, version 1
//                 b > 0  -> reject (a version the server never issued)
//   b = v         -> accept, version v + 1
//   b > v         -> reject
//   b < v         -> if the last accepted write came from d itself (and was not
//                    written by a conflict resolution):
//                       same content  -> replay: nothing written, version v
//                       other content -> accept, version v + 1
//                    otherwise        -> conflict: filed, version stays v
//
// Two ways to use it:
//
//   predictSerialized  pushes processed one at a time in a known order. The
//                      model keeps its own copy of every record and PREDICTS
//                      each verdict before comparing with what the server said.
//                      Nothing the server answered feeds the prediction.
//
//   auditObservedOrder pushes from devices syncing at the same time, whose
//                      processing order nobody chose. Each verdict depends only
//                      on the state of its own record, and that record's states
//                      are ordered by version, so the order per record is
//                      recovered from the versions the server reported. The
//                      model then re-decides every push in that order. Two
//                      writes claiming the same version cannot both be placed,
//                      and are reported — that is what a lost update looks like.

// The device_id a conflict resolution stamps on the version it writes. Named
// here from the specification, not imported.
const RESOLUTION_WRITER = "00000000-0000-0000-0000-000000000000";

export const VERDICT = Object.freeze({
  INSERT: "insert",
  ACCEPT: "accept",
  REPLAY: "replay",
  CONFLICT: "conflict",
  REJECT: "reject",
});

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(",")}}`;
}

/** What makes two writes "the same content": form identity, existence and answers. */
export function contentKey({ formType, formVersion, deleted, payload }) {
  return canonical({ formType, formVersion, deleted: Boolean(deleted), payload: payload ?? null });
}

/**
 * @param {null|{version:number, writer:string, content:string}} state
 * @param {{deviceId:string, baseVersion:number|null, content:string}} push
 */
export function decide(state, push) {
  const base = push.baseVersion ?? 0;
  if (!state) {
    return base > 0 ? { verdict: VERDICT.REJECT } : { verdict: VERDICT.INSERT, version: 1 };
  }
  if (base === state.version) return { verdict: VERDICT.ACCEPT, version: state.version + 1 };
  if (base > state.version) return { verdict: VERDICT.REJECT };
  if (state.writer !== RESOLUTION_WRITER && state.writer === push.deviceId) {
    return state.content === push.content
      ? { verdict: VERDICT.REPLAY, version: state.version }
      : { verdict: VERDICT.ACCEPT, version: state.version + 1 };
  }
  return { verdict: VERDICT.CONFLICT, version: state.version };
}

const writes = (verdict) => verdict === VERDICT.INSERT || verdict === VERDICT.ACCEPT;

/**
 * What the server's answer to one record of a push says happened, in the
 * oracle's vocabulary, with the version the answer names: the new version for
 * an accept, the unchanged one for a replay, and for a conflict the version it
 * collided with.
 */
export function observedVerdict(result, baseVersion) {
  if (result.status === "accepted") {
    if (result.replayed) return { verdict: VERDICT.REPLAY, version: result.version };
    if ((baseVersion ?? 0) === 0 && result.version === 1) return { verdict: VERDICT.INSERT, version: 1 };
    return { verdict: VERDICT.ACCEPT, version: result.version };
  }
  if (result.status === "conflict") return { verdict: VERDICT.CONFLICT, version: result.server?.version ?? null };
  if (result.status === "rejected") return { verdict: VERDICT.REJECT };
  return { verdict: result.status };
}

function sameOutcome(expected, observed) {
  if (expected.verdict !== observed.verdict) return false;
  if (expected.verdict === VERDICT.REJECT) return true;
  return expected.version === observed.version;
}

/**
 * @param {Array<{recordId, deviceId, baseVersion, content, result}>} pushes  in processing order
 */
export function predictSerialized(pushes) {
  const states = new Map();
  const mismatches = [];
  let expectedConflicts = 0;

  pushes.forEach((push, index) => {
    const state = states.get(push.recordId) ?? null;
    const expected = decide(state, push);
    const observed = observedVerdict(push.result, push.baseVersion);
    if (expected.verdict === VERDICT.CONFLICT) expectedConflicts += 1;
    if (!sameOutcome(expected, observed)) mismatches.push({ index, recordId: push.recordId, expected, observed });
    if (writes(expected.verdict)) {
      states.set(push.recordId, { version: expected.version, writer: push.deviceId, content: push.content });
    }
  });

  return { expectedConflicts, mismatches, states };
}

/** The version a push found the record at, according to the server's answer. */
function observedStateVersion(push) {
  const observed = observedVerdict(push.result, push.baseVersion);
  if (observed.verdict === VERDICT.INSERT) return 0;
  if (observed.verdict === VERDICT.ACCEPT) return observed.version - 1;
  if (observed.verdict === VERDICT.REPLAY || observed.verdict === VERDICT.CONFLICT) return observed.version;
  return null;
}

/**
 * @param {Array<{recordId, deviceId, baseVersion, content, result}>} pushes  in any order
 */
export function auditObservedOrder(pushes) {
  const byRecord = new Map();
  pushes.forEach((push, index) => {
    const list = byRecord.get(push.recordId) ?? [];
    list.push({ ...push, index, at: observedStateVersion(push) });
    byRecord.set(push.recordId, list);
  });

  const states = new Map();
  const mismatches = [];
  const unplaceable = [];
  let expectedConflicts = 0;

  for (const [recordId, list] of byRecord) {
    // By the version each push found, and within one version the pushes that
    // left it unchanged before the one that moved it on.
    list.sort((a, b) => {
      if (a.at !== b.at) return (a.at ?? Infinity) - (b.at ?? Infinity);
      const aw = writes(observedVerdict(a.result, a.baseVersion).verdict) ? 1 : 0;
      const bw = writes(observedVerdict(b.result, b.baseVersion).verdict) ? 1 : 0;
      return aw - bw || a.index - b.index;
    });

    let state = null;
    for (const push of list) {
      if (push.at !== (state?.version ?? 0)) {
        unplaceable.push({ index: push.index, recordId, foundVersion: push.at, modelVersion: state?.version ?? 0 });
      }
      const expected = decide(state, push);
      const observed = observedVerdict(push.result, push.baseVersion);
      if (expected.verdict === VERDICT.CONFLICT) expectedConflicts += 1;
      if (!sameOutcome(expected, observed)) mismatches.push({ index: push.index, recordId, expected, observed });
      if (writes(expected.verdict)) {
        state = { version: expected.version, writer: push.deviceId, content: push.content };
      }
    }
    if (state) states.set(recordId, state);
  }

  return { expectedConflicts, mismatches, unplaceable, states };
}
