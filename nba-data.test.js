import test from "node:test";
import assert from "node:assert/strict";
import { calculateEmpiricalHitRate, easternDate, marketCategoryMatches, isSupportedSportsbook, normalizeSportsbook, extractRecentGameLog, normalizeTeam, parseCandidateJson, parseCandidateAuditJson, findRosterPlayerId, rosterContainsPlayer, validateCandidateAgainstSchedule } from "./nba-data.js";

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

test("calculates empirical hit rate from the exact prop stat and side", () => {
  const games = Array.from({length: 12}, (_, i) => ({
    stats: { PTS: String(i % 2 === 0 ? 28 : 20), REB: "7", AST: "5", "3PT": "3-8" }
  }));
  const result = calculateEmpiricalHitRate(games, "points", 25.5, "over", 10);
  assert.equal(result.ok, true);
  assert.equal(result.sampleSize, 12);
  assert.equal(result.hits, 6);
  assert.equal(result.rate, 0.5);
  assert.equal(calculateEmpiricalHitRate(games.slice(0, 5), "points", 25.5, "over", 10).ok, false);
});

test("matches prop category labels without confusing different markets", () => {
  assert.equal(marketCategoryMatches("points", "Over 24.5 PTS"), true);
  assert.equal(marketCategoryMatches("rebounds", "Over 9.5 rebounds"), true);
  assert.equal(marketCategoryMatches("points", "Over 9.5 rebounds"), false);
  assert.equal(marketCategoryMatches("threes", "Over 3.5 3PM"), true);
});

test("parses structured market audit rows separately from player candidates", () => {
  assert.deepEqual(parseCandidateAuditJson('CANDIDATE_AUDIT_JSON: {"results":[{"fullName":"A","result":"FAIL"}]}'), [{fullName:"A",result:"FAIL"}]);
  assert.deepEqual(parseCandidateAuditJson("no audit"), []);
});

test("recognizes supported NBA sportsbooks without privileging FanDuel", () => {
  for (const book of ["FanDuel", "DraftKings", "BetMGM", "Caesars", "bet365", "ESPN BET", "Fanatics Sportsbook", "Hard Rock Bet", "BetRivers"]) {
    assert.equal(isSupportedSportsbook(book), true, book);
  }
  assert.equal(normalizeSportsbook("TheScore Bet"), "thescore");
  assert.equal(isSupportedSportsbook("random odds site"), false);
});
