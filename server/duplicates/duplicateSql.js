// "An open flag whose two households both still exist", as SQL: one fragment
// for the queue and the dashboard count, so the tile and the list it leads to
// can never disagree about how many pairs are waiting.
//
// A flag stays open when one of its records is deleted some other way (a
// worker deletes it, a conflict resolution does): the pair is no longer a
// question, but nothing decided it either. Hidden rather than closed, so a
// record restored by a later resolution brings its question back.
//
// Requires duplicate_flags aliased as `f` and the two records joined as `a`
// (f.record_id) and `b` (f.candidate_id). Binds no parameters.
export const OPEN_PAIR_LIVE_SQL = `
     f.status = 'open'
     AND a.deleted_at IS NULL
     AND b.deleted_at IS NULL`;

export const PAIR_RECORDS_JOIN = `
    JOIN records a ON a.id = f.record_id
    JOIN records b ON b.id = f.candidate_id`;
