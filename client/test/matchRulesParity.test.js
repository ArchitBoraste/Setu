import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as device from "../src/duplicates/matchRules.js";
import * as server from "../../server/duplicates/matchRules.js";

// The phone asks "possible duplicate?" with its copy of these rules and the
// server flags pairs for a supervisor with its own. If they read a name or a
// phone number differently, a worker is told one thing at the doorstep and
// the supervisor shown another, so both copies run over the same inputs here.
// The server's own test (server/test/matchRules.test.js) says what each rule
// should do; this one only says the two agree.

const NAMES = [
  "Sunita Patil",
  "  SUNITA   patil. ",
  "Patil, Sunita",
  "sunita paatil",
  "Savita Patil",
  "सुनीता पाटील",
  "सुनिता पाटील",
  "सुनीता पाटील।",
  "सुनीता पाटील".normalize("NFD"),
  "क्‍ष", // with a zero-width joiner
  "क्ष",
  "Ｓｕｎｉｔａ",
  "D'Souza-Mary",
  "!!!",
  "",
  "x".repeat(150),
  "😀 Ramesh",
  null,
  42,
];

const PHONES = [
  "9876543210",
  "+91 98765-43210",
  "098765 43210",
  "९८७६५४३२१०", // Devanagari digits
  "+९१ ९८७६५ ४३२१०",
  "９８７６５４３２１０", // full-width digits
  "૯૮૭૬૫૪૩૨૧૦", // Gujarati digits
  "98765 ४३२१०", // mixed
  "12345",
  "9999999999",
  "०००००००००००",
  9876543210,
  -9876543210,
  9876543210.5,
  "",
  null,
  {},
];

const LOCATIONS = [
  { lat: 18.5204, lng: 73.8567, accuracyM: 12 },
  { lat: 18.5204, lng: 73.8567, accuracyM: 50 },
  { lat: 18.5204, lng: 73.8567, accuracyM: 51 },
  { lat: 18.5204, lng: 73.8567 },
  { lat: 91, lng: 73.8567, accuracyM: 5 },
  { lat: "18.5", lng: 73.8567, accuracyM: 5 },
  [18.5204, 73.8567],
  null,
  "18.5204,73.8567",
];

describe("match rules parity: device and server agree", () => {
  test("the thresholds are the same numbers", () => {
    assert.deepEqual({ ...device.MATCH_RULES }, { ...server.MATCH_RULES });
    assert.deepEqual({ ...device.MATCH_STRENGTH }, { ...server.MATCH_STRENGTH });
  });

  test("normaliseName, including Devanagari and full-width letters", () => {
    for (const name of NAMES) {
      assert.equal(device.normaliseName(name), server.normaliseName(name), JSON.stringify(name));
    }
  });

  test("normalisePhone, including Devanagari, Gujarati and full-width digits", () => {
    for (const phone of PHONES) {
      assert.equal(device.normalisePhone(phone), server.normalisePhone(phone), JSON.stringify(phone));
    }
    // And the point of reading them: the same number however it was typed.
    for (const phone of ["९८७६५४३२१०", "９８７６５４３２１０", "+91 98765-43210", 9876543210]) {
      assert.equal(device.normalisePhone(phone), "9876543210", JSON.stringify(phone));
    }
  });

  test("normaliseLocation", () => {
    for (const location of LOCATIONS) {
      assert.deepEqual(
        device.normaliseLocation(location),
        server.normaliseLocation(location),
        JSON.stringify(location)
      );
    }
  });

  test("jaroWinkler and nameSimilarity over every pair of names", () => {
    const names = NAMES.map((name) => server.normaliseName(name)).filter(Boolean);
    for (const a of names) {
      for (const b of names) {
        assert.equal(device.jaroWinkler(a, b), server.jaroWinkler(a, b), `${a} / ${b}`);
        assert.equal(device.nameSimilarity(a, b), server.nameSimilarity(a, b), `${a} / ${b}`);
      }
    }
  });

  test("haversineM and boundingBox", () => {
    const a = { lat: 18.5204, lng: 73.8567 };
    const b = { lat: 18.5207, lng: 73.8569 };
    assert.equal(device.haversineM(a, b), server.haversineM(a, b));
    assert.deepEqual(device.boundingBox(a), server.boundingBox(a));
  });

  test("matchKeysFor, scoreMatch and rankMatches give the same answer", () => {
    const fields = { name: "headName", phone: "phone", location: "home" };
    const payloads = [
      { headName: "Sunita Patil", phone: "9876543210", home: { lat: 18.5204, lng: 73.8567, accuracyM: 10 } },
      { headName: "सुनीता पाटील", phone: "९८७६५४३२१०", home: { lat: 18.5205, lng: 73.8567, accuracyM: 10 } },
      { headName: "Sunita Paatil", phone: null, home: { lat: 18.5206, lng: 73.8568, accuracyM: 8 } },
      { headName: "Patil Sunita", phone: "", home: { lat: 18.52045, lng: 73.8567, accuracyM: 20 } },
      { headName: "Ramesh More", phone: "９８７６５４３２１０", home: null },
      { headName: "Savita Patil", phone: "9123456780", home: { lat: 18.5204, lng: 73.8566, accuracyM: 5 } },
    ];
    const deviceKeys = payloads.map((payload) => device.matchKeysFor(fields, payload));
    const serverKeys = payloads.map((payload) => server.matchKeysFor(fields, payload));
    assert.deepEqual(deviceKeys, serverKeys);

    for (const a of serverKeys) {
      for (const b of serverKeys) assert.deepEqual(device.scoreMatch(a, b), server.scoreMatch(a, b));
    }

    const candidates = serverKeys.map((keys, index) => ({ id: `r${index}`, keys }));
    for (const keys of serverKeys) {
      assert.deepEqual(device.rankMatches(keys, candidates), server.rankMatches(keys, candidates));
    }
  });
});
