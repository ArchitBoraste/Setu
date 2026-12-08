// The review-status rule as SQL: one fragment, used by every query that shows a
// status — the review queue, the dashboard counts and the CSV export.
//
// Its own module for the reason SERVER_TIME_FORMAT has one: three routes state
// the same rule, and three copies of a correlated subquery are three chances
// for one of them to forget the version match and start counting an approval
// of answers the record no longer has.
//
// The rule (see reviewRules.js): the latest review — reviewed_at, then id — whose
// record_version equals the record's version NOW. No such review: pending.
//
// Requires the records table aliased as `r` in the enclosing query, and binds
// no parameters. It makes `rv` the current review, or all-NULL when there is
// none; REVIEW_STATUS_SQL reads it.
//
// The subquery is answered from idx_reviews_record_version
// (record_id, record_version, reviewed_at, id) in index order, so the LIMIT 1
// reads one index entry per record rather than sorting its reviews.
export const CURRENT_REVIEW_JOIN = `
    LEFT JOIN record_reviews rv
      ON rv.id = (
        SELECT cr.id
          FROM record_reviews cr
         WHERE cr.record_id = r.id
           AND cr.record_version = r.version
         ORDER BY cr.reviewed_at DESC, cr.id DESC
         LIMIT 1)`;

/** 'pending', 'approved' or 'rejected', after CURRENT_REVIEW_JOIN. */
export const REVIEW_STATUS_SQL = `COALESCE(rv.decision, 'pending')`;

// The latest review of ANY version, as `lr`. Not a status — an earlier
// version's review says nothing about the answers the record holds now — but
// what the queue shows beside a record that came back: "rejected at v3: <what
// to fix>", so a supervisor can check the fix against the request. Requires
// `r`, binds nothing.
export const LATEST_REVIEW_JOIN = `
    LEFT JOIN record_reviews lr
      ON lr.id = (
        SELECT pr.id
          FROM record_reviews pr
         WHERE pr.record_id = r.id
         ORDER BY pr.reviewed_at DESC, pr.id DESC
         LIMIT 1)`;
