import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { DIGEST_KINDS, KNOWN_KINDS, PUSH_KIND, SCREEN, pushPayload, renderNotification } from "../push/pushTemplates.js";

// THE RULE: a notification carries no household data. It passes through a
// push service and lands on a lock screen. These fixtures are what a careless
// change would most likely let through: names in two scripts, short codes,
// answers, coordinates, a remark, a staff name, ids.
const HOUSEHOLD_FIXTURES = [
  "Sunita Patil",
  "सुनीता पाटील",
  "K7QM-00042",
  "ZZZZ-00001",
  "9876543210",
  "18.4612",
  "73.8573",
  "18.46, 73.86",
  "Wadgaon Budruk",
  "wrong age, check with family",
  "Asha Supervisor",
  "4a5b6c7d-8e9f-4a0b-8c1d-2e3f4a5b6c7d",
];

// Every kind, at counts that exercise singular and plural.
const EVERY_COMBINATION = [];
for (const kind of KNOWN_KINDS) {
  for (const n of [1, 2, 37]) EVERY_COMBINATION.push({ [kind]: n });
}
EVERY_COMBINATION.push(Object.fromEntries([...KNOWN_KINDS].map((kind) => [kind, 3])));

function everyString(notification) {
  return JSON.stringify(pushPayload(notification));
}

describe("notification templates contain no household data", () => {
  test("no fixture appears in any template, in any combination", () => {
    for (const counts of EVERY_COMBINATION) {
      const text = everyString(renderNotification(counts));
      for (const fixture of HOUSEHOLD_FIXTURES) {
        assert.ok(!text.includes(fixture), `${fixture} leaked into ${text}`);
      }
    }
  });

  test("text handed in where a count belongs never comes out", () => {
    const counts = {
      [PUSH_KIND.SENT_BACK]: "Sunita Patil",
      [PUSH_KIND.CONFLICTS_OPEN]: "K7QM-00042",
      [PUSH_KIND.REVIEWS_WAITING]: 18.4612,
      [PUSH_KIND.DUPLICATES_FLAGGED]: -3,
      [PUSH_KIND.FORM_PUBLISHED]: { toString: () => "सुनीता पाटील" },
      householdName: "Sunita Patil",
      shortCode: "K7QM-00042",
      location: "18.46, 73.86",
    };
    assert.equal(renderNotification(counts), null);
  });

  test("unknown fields beside real counts are ignored, and the payload has only fixed keys", () => {
    const n = renderNotification({ [PUSH_KIND.SENT_BACK]: 2, name: "Sunita Patil", code: "K7QM-00042" });
    const payload = pushPayload(n);
    assert.deepEqual(Object.keys(payload).sort(), ["body", "screen", "tag", "title", "v"]);
    for (const fixture of HOUSEHOLD_FIXTURES) assert.ok(!JSON.stringify(payload).includes(fixture));
  });

  test("the only digits in a notice are the counts", () => {
    const n = renderNotification({ [PUSH_KIND.SENT_BACK]: 4, [PUSH_KIND.CONFLICTS_OPEN]: 7 });
    assert.deepEqual(n.body.match(/\d+/g), ["4", "7"]);
  });
});

describe("renderNotification", () => {
  test("says how many, with the right plural", () => {
    assert.equal(
      renderNotification({ [PUSH_KIND.SENT_BACK]: 1 }).body,
      "1 record was sent back for fixing. Open Setu to see it."
    );
    assert.equal(
      renderNotification({ [PUSH_KIND.REVIEWS_WAITING]: 3 }).body,
      "3 records waiting for your review. Open Setu to see it."
    );
  });

  test("a merged notice lists the most pressing first and opens that screen", () => {
    const n = renderNotification({ [PUSH_KIND.FORM_PUBLISHED]: 1, [PUSH_KIND.SENT_BACK]: 2 });
    assert.match(n.body, /^2 records were sent back for fixing\. A new form version is ready\./);
    assert.equal(n.screen, SCREEN.NEEDS_FIXING);
    assert.equal(n.tag, "setu-updates");
  });

  test("a digest has its own tag, so it does not replace an unread worker notice", () => {
    const n = renderNotification({ [PUSH_KIND.CONFLICTS_OPEN]: 1, [PUSH_KIND.DUPLICATES_FLAGGED]: 2 });
    assert.equal(n.tag, "setu-digest");
    assert.equal(n.screen, SCREEN.CONFLICTS);
  });

  test("nothing to say is null", () => {
    assert.equal(renderNotification({}), null);
    assert.equal(renderNotification(null), null);
  });

  test("every supervisor kind is a digest kind, and no worker kind is", () => {
    assert.deepEqual(
      [...DIGEST_KINDS].sort(),
      [PUSH_KIND.CONFLICTS_OPEN, PUSH_KIND.DUPLICATES_FLAGGED, PUSH_KIND.REVIEWS_WAITING].sort()
    );
  });

  test("every screen a notice can open is one the service worker knows", () => {
    for (const counts of EVERY_COMBINATION) {
      assert.ok(Object.values(SCREEN).includes(renderNotification(counts).screen));
    }
  });
});
