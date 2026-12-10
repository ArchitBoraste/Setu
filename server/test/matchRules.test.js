import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  MATCH_RULES,
  MATCH_STRENGTH,
  boundingBox,
  hasMatchKeys,
  haversineM,
  jaroWinkler,
  matchKeysFor,
  nameSimilarity,
  normaliseLocation,
  normaliseName,
  normalisePhone,
  rankMatches,
  scoreMatch,
} from "../duplicates/matchRules.js";

// Wadgaon, near Pune. 0.0001 degrees of latitude is about 11.1 m.
const HERE = { lat: 18.52, lng: 73.85 };
const north = (metres) => HERE.lat + metres / 111195;

const keys = (overrides = {}) => ({
  nameNorm: null,
  phoneNorm: null,
  lat: null,
  lng: null,
  ...overrides,
});

describe("normaliseName", () => {
  test("NFC, lower case, punctuation gone, whitespace collapsed", () => {
    assert.equal(normaliseName("  Sunita   PATIL. "), "sunita patil");
    assert.equal(normaliseName("Patil, Sunita (Smt.)"), "patil sunita smt");
    assert.equal(normaliseName("O'Brien-Smith"), "o brien smith");
    assert.equal(normaliseName("Ram\tKumar\nYadav"), "ram kumar yadav");
  });

  test("Devanagari: vowel signs kept, danda dropped, composed and decomposed agree", () => {
    assert.equal(normaliseName("सुनीता पाटील।"), "सुनीता पाटील");
    // क़ as one code point and as क + nukta are one letter after NFC.
    assert.equal(normaliseName("क़"), normaliseName("क़"));
  });

  test("zero-width joiners change a conjunct's shape, not the name", () => {
    assert.equal(normaliseName("क्‍ष"), normaliseName("क्ष"));
    assert.equal(normaliseName("Sun​ita"), "sunita");
  });

  test("not transliterated: the two scripts stay strangers (a known gap)", () => {
    assert.notEqual(normaliseName("सुनीता पाटील"), normaliseName("Sunita Patil"));
  });

  test("nothing left is null, and the length is capped in code points", () => {
    assert.equal(normaliseName("  ...  "), null);
    assert.equal(normaliseName(""), null);
    assert.equal(normaliseName(42), null);
    assert.equal(normaliseName(null), null);
    assert.equal(Array.from(normaliseName("अ".repeat(150))).length, MATCH_RULES.MAX_NAME_LENGTH);
  });
});

describe("normalisePhone", () => {
  test("the last ten ASCII digits, whatever was around them", () => {
    assert.equal(normalisePhone("9876543210"), "9876543210");
    assert.equal(normalisePhone("+91 98765-43210"), "9876543210");
    assert.equal(normalisePhone("098765 43210"), "9876543210");
    assert.equal(normalisePhone("(0) 98765 43210"), "9876543210");
  });

  test("Devanagari and full-width digits are the same number", () => {
    assert.equal(normalisePhone("९८७६५४३२१०"), "9876543210");
    assert.equal(normalisePhone("+९१ ९८७६५ ४३२१०"), "9876543210");
    assert.equal(normalisePhone("９８７６５４３２１０"), "9876543210");
    assert.equal(normalisePhone("98765४३२१०"), "9876543210");
  });

  test("a number field's answer is read the same way", () => {
    assert.equal(normalisePhone(9876543210), "9876543210");
    assert.equal(normalisePhone(919876543210), "9876543210");
    assert.equal(normalisePhone(98765.4321), null);
    assert.equal(normalisePhone(-9876543210), null);
  });

  test("too short, or a placeholder everyone types, is no phone", () => {
    assert.equal(normalisePhone("12345"), null);
    assert.equal(normalisePhone("987654321"), null);
    assert.equal(normalisePhone("9999999999"), null);
    assert.equal(normalisePhone("0000000000"), null);
    assert.equal(normalisePhone("+91 0000000000"), null);
    assert.equal(normalisePhone(""), null);
    assert.equal(normalisePhone(null), null);
    assert.equal(normalisePhone({ phone: "9876543210" }), null);
  });
});

describe("normaliseLocation", () => {
  const fix = (accuracyM) => ({ ...HERE, accuracyM, capturedAt: "2026-12-01T10:00:00.000Z" });

  test("a fix within the accuracy threshold is used", () => {
    assert.deepEqual(normaliseLocation(fix(12)), HERE);
    assert.deepEqual(normaliseLocation(fix(MATCH_RULES.MAX_LOCATION_ACCURACY_M)), HERE);
  });

  test("a fix rougher than the threshold is ignored", () => {
    assert.equal(normaliseLocation(fix(MATCH_RULES.MAX_LOCATION_ACCURACY_M + 0.1)), null);
    assert.equal(normaliseLocation(fix(500)), null);
  });

  test("the threshold is a parameter", () => {
    assert.deepEqual(normaliseLocation(fix(80), 100), HERE);
    assert.equal(normaliseLocation(fix(20), 10), null);
  });

  test("anything that is not a location is null", () => {
    assert.equal(normaliseLocation(null), null);
    assert.equal(normaliseLocation("near the temple"), null);
    assert.equal(normaliseLocation({ lat: 95, lng: 0, accuracyM: 5 }), null);
    assert.equal(normaliseLocation({ lat: 18, lng: 73 }), null);
  });
});

describe("matchKeysFor: through the record's own version's fields", () => {
  const payload = {
    head: "Sunita Patil",
    mobile: "+91 98765 43210",
    home: { ...HERE, accuracyM: 8, capturedAt: "2026-12-01T10:00:00.000Z" },
  };

  test("reads each marked field", () => {
    assert.deepEqual(matchKeysFor({ name: "head", phone: "mobile", location: "home" }, payload), {
      nameNorm: "sunita patil",
      phoneNorm: "9876543210",
      lat: HERE.lat,
      lng: HERE.lng,
    });
  });

  test("an unmarked role, or a form with none marked, gives no key", () => {
    assert.deepEqual(matchKeysFor({ name: "head", phone: null, location: null }, payload), {
      nameNorm: "sunita patil",
      phoneNorm: null,
      lat: null,
      lng: null,
    });
    assert.equal(hasMatchKeys(matchKeysFor(null, payload)), false);
    assert.equal(hasMatchKeys(matchKeysFor({ name: "missing" }, payload)), false);
  });
});

describe("similarity and distance", () => {
  test("Jaro-Winkler on the textbook pairs", () => {
    assert.equal(jaroWinkler("martha", "martha"), 1);
    assert.equal(Number(jaroWinkler("martha", "marhta").toFixed(3)), 0.961);
    assert.equal(Number(jaroWinkler("dixon", "dicksonx").toFixed(3)), 0.813);
    assert.equal(jaroWinkler("abc", "xyz"), 0);
    assert.equal(jaroWinkler("", ""), 1);
    assert.equal(jaroWinkler("a", ""), 0);
  });

  test("counts Devanagari letters, not UTF-16 units", () => {
    assert.ok(jaroWinkler("सुनीता", "सुनिता") > 0.9);
  });

  test("word order does not hide a name", () => {
    assert.equal(nameSimilarity("patil sunita", "sunita patil"), 1);
  });

  test("haversine: 0.001 degrees of latitude is about 111 m", () => {
    const d = haversineM(HERE, { lat: HERE.lat + 0.001, lng: HERE.lng });
    assert.ok(Math.abs(d - 111.2) < 0.5, String(d));
    assert.equal(haversineM(HERE, HERE), 0);
  });

  test("the bounding box holds the whole circle, a little generously", () => {
    const box = boundingBox(HERE, 50);
    assert.ok(box.minLat < HERE.lat && box.maxLat > HERE.lat);
    const east = haversineM(HERE, { lat: HERE.lat, lng: box.maxLng });
    const northEdge = haversineM(HERE, { lat: box.maxLat, lng: HERE.lng });
    assert.ok(east >= 49.99 && east < 51, String(east));
    assert.ok(northEdge >= 49.99 && northEdge < 51, String(northEdge));
  });
});

describe("scoreMatch: thresholds and reasons", () => {
  test("the same phone is strong on its own", () => {
    const match = scoreMatch(keys({ phoneNorm: "9876543210" }), keys({ phoneNorm: "9876543210" }));
    assert.equal(match.score, MATCH_RULES.SCORE_PHONE);
    assert.equal(match.strength, MATCH_STRENGTH.STRONG);
    assert.equal(match.likely, true);
    assert.deepEqual(match.reasons, ["same phone"]);
  });

  test("a similar name within NEARBY_M is medium, and says how similar and how far", () => {
    const a = keys({ nameNorm: "sunita patil", ...HERE });
    const b = keys({ nameNorm: "sunita paatil", lat: north(30), lng: HERE.lng });
    const match = scoreMatch(a, b);
    assert.equal(match.score, MATCH_RULES.SCORE_NAME_NEARBY);
    assert.equal(match.strength, MATCH_STRENGTH.MEDIUM);
    assert.equal(match.likely, true);
    assert.deepEqual(match.reasons, ["name 98% similar, 30 m apart"]);
    assert.equal(Math.round(match.distanceM), 30);
  });

  test("an identical name is said as the same name", () => {
    const a = keys({ nameNorm: "sunita patil", ...HERE });
    const b = keys({ nameNorm: "sunita patil", lat: north(12), lng: HERE.lng });
    assert.deepEqual(scoreMatch(a, b).reasons, ["same name, 12 m apart"]);
  });

  test("both: the highest score and both reasons", () => {
    const a = keys({ nameNorm: "sunita patil", phoneNorm: "9876543210", ...HERE });
    const b = keys({ nameNorm: "sunita patil", phoneNorm: "9876543210", lat: north(5), lng: HERE.lng });
    const match = scoreMatch(a, b);
    assert.equal(match.score, MATCH_RULES.SCORE_BOTH);
    assert.equal(match.strength, MATCH_STRENGTH.STRONG);
    assert.deepEqual(match.reasons, ["same phone", "same name, 5 m apart"]);
  });

  test("a similar name too far away is nothing: that is a namesake in the next lane", () => {
    const a = keys({ nameNorm: "sunita patil", ...HERE });
    const b = keys({ nameNorm: "sunita patil", lat: north(MATCH_RULES.NEARBY_M + 5), lng: HERE.lng });
    const match = scoreMatch(a, b);
    assert.equal(match.score, 0);
    assert.equal(match.likely, false);
    assert.deepEqual(match.reasons, []);
  });

  test("a name with no location on either side is nothing", () => {
    const match = scoreMatch(keys({ nameNorm: "sunita patil" }), keys({ nameNorm: "sunita patil" }));
    assert.equal(match.score, 0);
    assert.equal(match.distanceM, null);
  });

  test("next door is nothing without a similar name: those are neighbours", () => {
    const a = keys({ nameNorm: "sunita patil", ...HERE });
    const b = keys({ nameNorm: "ramesh more", lat: north(10), lng: HERE.lng });
    assert.equal(scoreMatch(a, b).score, 0);
  });

  test("names just under the threshold are not similar", () => {
    // 0.879: a shared first name and a different surname.
    const a = keys({ nameNorm: "ramesh pawar", ...HERE });
    const b = keys({ nameNorm: "ramesh more", lat: north(10), lng: HERE.lng });
    const match = scoreMatch(a, b);
    assert.ok(match.similarity < MATCH_RULES.NAME_SIMILARITY);
    assert.equal(match.likely, false);
  });

  test("no phone on either side never matches by phone", () => {
    assert.equal(scoreMatch(keys(), keys()).score, 0);
    assert.equal(scoreMatch(keys({ phoneNorm: "9876543210" }), keys()).score, 0);
  });

  test("every likely score clears LIKELY_SCORE and the medium one is the weakest", () => {
    assert.ok(MATCH_RULES.SCORE_NAME_NEARBY >= MATCH_RULES.LIKELY_SCORE);
    assert.ok(MATCH_RULES.SCORE_PHONE > MATCH_RULES.SCORE_NAME_NEARBY);
    assert.ok(MATCH_RULES.SCORE_BOTH > MATCH_RULES.SCORE_PHONE);
  });
});

describe("rankMatches", () => {
  test("likely matches only, best first, then nearest", () => {
    const subject = keys({ nameNorm: "sunita patil", phoneNorm: "9876543210", ...HERE });
    const ranked = rankMatches(subject, [
      { id: "far-namesake", keys: keys({ nameNorm: "sunita patil", lat: north(400), lng: HERE.lng }) },
      { id: "near-name", keys: keys({ nameNorm: "sunita patil", lat: north(40), lng: HERE.lng }) },
      { id: "nearer-name", keys: keys({ nameNorm: "sunita patil", lat: north(10), lng: HERE.lng }) },
      { id: "phone", keys: keys({ phoneNorm: "9876543210" }) },
      { id: "both", keys: keys({ nameNorm: "sunita patil", phoneNorm: "9876543210", ...HERE }) },
    ]);
    assert.deepEqual(
      ranked.map((m) => m.id),
      ["both", "phone", "nearer-name", "near-name"]
    );
  });
});
