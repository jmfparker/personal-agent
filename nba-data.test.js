import test from "node:test";
import assert from "node:assert/strict";
import { easternDate, extractRecentGameLog, normalizeTeam, parseCandidateJson, findRosterPlayerId, rosterContainsPlayer, validateCandidateAgainstSchedule } from "./nba-data.js";

const now = Date.parse("2026-12-25T22:00:00Z");
const schedule = [
  { away: "OKC", home: "MIN", tipUtc: "2026-12-26T01:00:00Z", status: "upcoming" },
  { away: "GS", home: "DEN", tipUtc: "2026-12-26T03:30:00Z", status: "upcoming" },
  { away: "NYK", home: "SAS", tipUtc: "2026-12-25T17:00:00Z", status: "completed" }
];

test("team aliases normalize common scoreboard abbreviations", () => {
  assert.equal(normalizeTeam("GSW"), "GS");
  assert.equal(normalizeTeam("SA"), "SAS");
  assert.equal(normalizeTeam("NO"), "NOP");
});

test("candidate must match an upcoming scheduled matchup and Eastern date", () => {
  const result = validateCandidateAgainstSchedule({
    fullName: "Anthony Edwards", team: "MIN", opponent: "OKC",
    gameDate: "2026-12-26", propCategory: "points"
  }, schedule, now);
  assert.equal(result.ok, false);
  assert.match(result.reason, /date/);
  const valid = validateCandidateAgainstSchedule({
    fullName: "Anthony Edwards", team: "MIN", opponent: "OKC",
    gameDate: "2026-12-25", propCategory: "points"
  }, schedule, Date.parse("2026-12-25T20:00:00Z"));
  assert.equal(valid.ok, true);
});

test("rejects completed, unscheduled, and already-started games", () => {
  assert.equal(validateCandidateAgainstSchedule({
    fullName: "Player", team: "SAS", opponent: "NYK",
    gameDate: "2026-12-25", propCategory: "points"
  }, schedule, now).ok, false);
  assert.equal(validateCandidateAgainstSchedule({
    fullName: "Player", team: "LAL", opponent: "PHI",
    gameDate: "2026-12-25", propCategory: "points"
  }, schedule, now).ok, false);
});

test("candidate JSON parser extracts only an explicit JSON object", () => {
  assert.deepEqual(parseCandidateJson('Notes\nCANDIDATES_JSON: {"candidates":[{"fullName":"A"}]}'), [{fullName:"A"}]);
  assert.deepEqual(parseCandidateJson("no structured data"), []);
});

test("roster verification requires exact normalized player-name match", () => {
  assert.equal(rosterContainsPlayer([{ fullName: "Anthony Edwards" }], "Anthony Edwards"), true);
  assert.equal(rosterContainsPlayer([{ fullName: "Anthony Edwards" }], "Karl-Anthony Towns"), false);
});

test("Eastern date is calculated from the scheduled UTC tip", () => {
  assert.equal(easternDate("2026-12-26T01:00:00Z"), "2026-12-25");
});

test("extracts dated per-game stats from ESPN seasonTypes and event metadata", () => {
  const rows = extractRecentGameLog({
    labels: ["MIN", "REB", "AST", "PTS"],
    events: {
      "g1": { gameDate: "2026-12-20T00:00Z", opponent: { abbreviation: "BOS" }, gameResult: "W" },
      "g2": { gameDate: "2026-12-18T00:00Z", opponent: { abbreviation: "NYK" }, gameResult: "L" }
    },
    seasonTypes: [{ displayName: "2026-27 Regular Season", categories: [{ events: [
      { eventId: "g2", stats: ["30", "4", "5", "21"] },
      { eventId: "g1", stats: ["35", "8", "6", "28"] }
    ] }] }]
  }, 10);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].eventId, "g1");
  assert.equal(rows[0].stats.PTS, "28");
  assert.equal(rows[1].opponent, "NYK");
});
