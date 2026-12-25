const TEAM_ALIASES = { GSW: "GS", NO: "NOP", NOP: "NOP", SA: "SAS", NY: "NYK", UTAH: "UTA", PHX: "PHX", BKN: "BKN" };

export function normalizeTeam(value) {
  const key = String(value || "").trim().toUpperCase().replace(/[^A-Z]/g, "");
  return TEAM_ALIASES[key] || key;
}

export function normalizePlayerName(value) {
  return String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function easternDate(value) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date(value));
  const get = type => parts.find(part => part.type === type)?.value || "";
  return get("year") + "-" + get("month") + "-" + get("day");
}


export function parseJsonAfterMarker(text, markerName, arrayKey) {
  const source = String(text || "");
  const marker = source.match(new RegExp(markerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*:\\s*", "i"));
  if (!marker) return null;
  const tail = source.slice(marker.index + marker[0].length);
  const start = tail.indexOf("{");
  if (start < 0) return null;
  let depth = 0, quoted = false, escaped = false, end = -1;
  for (let i = start; i < tail.length; i++) {
    const ch = tail[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { end = i + 1; break; }
  }
  if (end < 0) return null;
  try {
    const parsed = JSON.parse(tail.slice(start, end));
    return arrayKey ? (Array.isArray(parsed?.[arrayKey]) ? parsed[arrayKey] : null) : parsed;
  } catch { return null; }
}

export function parseCandidateJson(text) {
  return parseJsonAfterMarker(text, "CANDIDATES_JSON", "candidates")?.slice(0, 20) || [];
}

export function parseCandidateAuditJson(text) {
  return parseJsonAfterMarker(text, "CANDIDATE_AUDIT_JSON", "results") || [];
}

export function validateCandidateAgainstSchedule(candidate, schedule, nowMs = Date.now()) {
  const name = String(candidate?.fullName || "").trim();
  const team = normalizeTeam(candidate?.team);
  const opponent = normalizeTeam(candidate?.opponent);
  if (!name || !team || !opponent || team === opponent) return { ok: false, reason: "missing or invalid player/team/opponent fields" };
  const game = (Array.isArray(schedule) ? schedule : []).find(item => {
    const pair = [normalizeTeam(item.away), normalizeTeam(item.home)];
    return pair.includes(team) && pair.includes(opponent);
  });
  if (!game) return { ok: false, reason: "candidate matchup is not on the authoritative schedule" };
  if (game.status !== "upcoming") return { ok: false, reason: "game is not marked upcoming by the authoritative schedule" };
  const tip = Date.parse(game.tipUtc || "");
  if (!Number.isFinite(tip) || tip <= nowMs) return { ok: false, reason: "game tip is not strictly in the future" };
  const scheduledDate = easternDate(game.tipUtc);
  if (String(candidate.gameDate || "") !== scheduledDate) return { ok: false, reason: "candidate date does not match the scheduled Eastern date" };
  if (!String(candidate.propCategory || "").trim()) return { ok: false, reason: "prop category is missing" };
  return { ok: true, game, team, opponent };
}

export function rosterContainsPlayer(roster, fullName) {
  const target = normalizePlayerName(fullName);
  if (!target || !Array.isArray(roster)) return false;
  const names = [];
  const visit = value => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    for (const key of ["fullName", "displayName", "name"]) {
      if (typeof value[key] === "string") names.push(value[key]);
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== "links" && child && typeof child === "object") visit(child);
    }
  };
  visit(roster);
  return names.some(name => normalizePlayerName(name) === target);
}

export function findRosterPlayerId(roster, fullName) {
  const target = normalizePlayerName(fullName);
  let found = null;
  const visit = value => {
    if (!value || typeof value !== "object" || found) return;
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    const matches = ["fullName", "displayName", "name"].some(key =>
      typeof value[key] === "string" && normalizePlayerName(value[key]) === target
    );
    if (matches) {
      const id = value.id || value.athlete?.id || value.player?.id;
      if (id) { found = String(id); return; }
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== "links" && child && typeof child === "object") visit(child);
    }
  };
  visit(roster);
  return found;
}

export function extractRecentGameLog(data, limit = 15) {
  const labels = Array.isArray(data?.labels) ? data.labels : [];
  const eventMap = data?.events && typeof data.events === "object" ? data.events : {};
  const rows = [];
  const seen = new Set();
  for (const season of Array.isArray(data?.seasonTypes) ? data.seasonTypes : []) {
    if (/preseason/i.test(String(season?.displayName || ""))) continue;
    for (const category of Array.isArray(season?.categories) ? season.categories : []) {
      for (const row of Array.isArray(category?.events) ? category.events : []) {
        const eventId = String(row?.eventId || "");
        const meta = eventMap[eventId];
        const date = meta?.gameDate || meta?.date || "";
        if (!eventId || seen.has(eventId) || !date || !Array.isArray(row?.stats)) continue;
        const stats = {};
        for (let i = 0; i < Math.min(labels.length, row.stats.length); i++) {
          stats[String(labels[i])] = row.stats[i];
        }
        if (!Object.keys(stats).length) continue;
        seen.add(eventId);
        rows.push({
          eventId,
          date,
          opponent: meta?.opponent?.abbreviation || meta?.opponent?.displayName || null,
          result: meta?.gameResult || null,
          stats
        });
      }
    }
  }
  return rows.sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, Math.max(1, Math.min(30, limit)));
}

export function calculateEmpiricalHitRate(games, propCategory, line, side, minSample = 10) {
  const category = String(propCategory || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const threshold = Number(line);
  const direction = String(side || "").toLowerCase();
  if (!Number.isFinite(threshold) || !["over", "under"].includes(direction)) return { ok: false, reason: "invalid line or side" };
  const keyMap = {
    points: ["PTS"], point: ["PTS"], pts: ["PTS"],
    rebounds: ["REB"], rebound: ["REB"], reb: ["REB"],
    assists: ["AST"], assist: ["AST"], ast: ["AST"],
    blocks: ["BLK"], block: ["BLK"], blk: ["BLK"],
    steals: ["STL"], steal: ["STL"], stl: ["STL"],
    threes: ["3PT"], "3pointers": ["3PT"], "3pointer": ["3PT"], "3pt": ["3PT"], "3pm": ["3PT"], "3p": ["3PT"], threepointers: ["3PT"], threepointer: ["3PT"], threepm: ["3PT"], threept: ["3PT"],
    pra: ["PTS", "REB", "AST"], pr: ["PTS", "REB"], pa: ["PTS", "AST"], ra: ["REB", "AST"]
  };
  const keys = keyMap[category];
  if (!keys) return { ok: false, reason: "unsupported prop category" };
  const values = [];
  for (const game of Array.isArray(games) ? games : []) {
    const parts = keys.map(key => {
      const raw = game?.stats?.[key];
      if (raw === undefined || raw === null) return NaN;
      const text = String(raw).trim();
      const number = key === "3PT" ? Number(text.split("-")[0]) : Number(text);
      return Number.isFinite(number) ? number : NaN;
    });
    if (parts.some(value => !Number.isFinite(value))) continue;
    values.push(parts.reduce((sum, value) => sum + value, 0));
  }
  if (values.length < minSample) return { ok: false, reason: "insufficient game-log sample", sampleSize: values.length, required: minSample, values };
  const hits = values.filter(value => direction === "over" ? value > threshold : value < threshold).length;
  return { ok: true, sampleSize: values.length, hits, rate: hits / values.length, values };
}

export function marketCategoryMatches(category, text) {
  const normalize = value => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const key = normalize(category);
  const aliases = {
    points: ["points", "point", "pts"], rebounds: ["rebounds", "rebound", "reb"],
    assists: ["assists", "assist", "ast"], blocks: ["blocks", "block", "blk"],
    steals: ["steals", "steal", "stl"], threes: ["threes", "3pointers", "3pointer", "3pt", "3pm", "3p"], "3pointers": ["3pointers", "3pointer", "3pt", "3pm", "3p"], "3pt": ["3pt", "3pm", "3p"], "3pm": ["3pm", "3pt", "3p"],
    pra: ["pra", "pointsreboundsassists"], pr: ["pr", "pointsrebounds"],
    pa: ["pa", "pointsassists"], ra: ["ra", "reboundsassists"]
  };
  const allowed = aliases[key] || [key];
  const haystack = normalize(text);
  return Boolean(key) && allowed.some(alias => alias && haystack.includes(normalize(alias)));
}

export const SUPPORTED_NBA_SPORTBOOKS = Object.freeze([
  "FanDuel", "DraftKings", "BetMGM", "Caesars", "bet365", "ESPN BET",
  "Fanatics Sportsbook", "Hard Rock Bet", "BetRivers", "Bally Bet",
  "theScore Bet", "Circa Sports", "SuperBook", "Betfred"
]);

export function normalizeSportsbook(value) {
  const normalized = String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const aliases = {
    fanduel: "fanduel", draftkings: "draftkings", betmgm: "betmgm",
    caesars: "caesars", bet365: "bet365", espnbet: "espnbet",
    fanatics: "fanatics", fanaticssportsbook: "fanatics",
    hardrock: "hardrock", hardrockbet: "hardrock",
    betrivers: "betrivers", ballybet: "ballybet",
    thescore: "thescore", thescorebet: "thescore",
    circa: "circa", circasports: "circa",
    superbook: "superbook", betfred: "betfred"
  };
  return aliases[normalized] || "";
}

export function isSupportedSportsbook(value) {
  return Boolean(normalizeSportsbook(value));
}
