const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const MAX_ATTEMPTS = 3;
// Never hold a Worker request open for a long provider quota reset. Longer waits are
// recorded and surfaced to the caller instead of being retried inside this invocation.
const MAX_AUTOMATIC_WAIT_MS = 15000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function retryDecision(response, attempt) {
  const data = await response.clone().json().catch(() => ({}));
  const error = data?.error || {};
  const message = String(error.message || data?.message || "");
  const code = String(error.code || error.type || "").toLowerCase();
  const text = (code + " " + message).toLowerCase();
  const quotaExhausted = /insufficient_quota|billing|daily (?:token |request )?limit|quota (?:exceeded|exhausted)|exceeded your current quota/.test(text);
  if (quotaExhausted) return { retry: false, reason: "quota_exhausted", delayMs: 0 };

  let delayMs = 0;
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) delayMs = Math.ceil(seconds * 1000);
    else {
      const date = Date.parse(retryAfter);
      if (Number.isFinite(date)) delayMs = Math.max(0, date - Date.now());
    }
  }
  if (!delayMs) {
    const reset = response.headers.get("x-ratelimit-reset-tokens") || response.headers.get("x-ratelimit-reset-requests");
    if (reset) {
      const match = reset.match(/^(\d+(?:\.\d+)?)(ms|s|m)?$/i);
      if (match) delayMs = Math.ceil(Number(match[1]) * ((match[2] || "s").toLowerCase() === "m" ? 60000 : (match[2] || "s").toLowerCase() === "ms" ? 1 : 1000));
    }
  }
  if (!delayMs) {
    const match = message.match(/try again in\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?|m|minutes?)/i);
    if (match) {
      const amount = Number(match[1]);
      const unit = match[2].toLowerCase();
      delayMs = Math.ceil(amount * (unit.startsWith("m") ? 60000 : unit.startsWith("s") ? 1000 : 1));
    } else delayMs = Math.min(500 * (2 ** attempt), MAX_AUTOMATIC_WAIT_MS);
  }
  if (delayMs > MAX_AUTOMATIC_WAIT_MS) return { retry: false, reason: "retry_after_too_long", delayMs };
  return { retry: true, reason: "temporary_throttle", delayMs };
}

async function recordMetric(env, event) {
  if (!env?.ASTER_MEMORY) return;
  const day = new Date().toISOString().slice(0, 10);
  const key = "ops:metrics:" + day;
  try {
    const current = await env.ASTER_MEMORY.get(key, "json") || {
      date: day, requests: 0, successes: 0, errors: 0, rateLimits: 0,
      retries: 0, retrySkipped: 0, quotaExhausted: 0, totalLatencyMs: 0, lastUpdated: null
    };
    current.requests += 1;
    current.totalTokens = (current.totalTokens || 0) + (event.totalTokens || 0);
    current.promptTokens = (current.promptTokens || 0) + (event.promptTokens || 0);
    current.completionTokens = (current.completionTokens || 0) + (event.completionTokens || 0);
    if (event.ok) current.successes += 1;
    else current.errors += 1;
    if (event.status === 429) current.rateLimits += 1;
    if (event.retry) current.retries += 1;
    if (event.retrySkipped) current.retrySkipped += 1;
    if (event.quotaExhausted) current.quotaExhausted += 1;
    current.totalLatencyMs += event.latencyMs;
    current.averageLatencyMs = Math.round(current.totalLatencyMs / current.requests);
    current.lastUpdated = new Date().toISOString();
    await env.ASTER_MEMORY.put(key, JSON.stringify(current), { expirationTtl: 60 * 60 * 24 * 14 });
    const eventKey = "ops:events:" + day;
    const events = await env.ASTER_MEMORY.get(eventKey, "json") || [];
    events.push({ at: new Date().toISOString(), operation: event.operation, status: event.status, latencyMs: event.latencyMs, retry: !!event.retry, retrySkipped: !!event.retrySkipped, retryReason: event.retryReason || null, retryAfterMs: event.retryAfterMs || 0, quotaExhausted: !!event.quotaExhausted, totalTokens: event.totalTokens || 0 });
    await env.ASTER_MEMORY.put(eventKey, JSON.stringify(events.slice(-100)), { expirationTtl: 60 * 60 * 24 * 7 });
  } catch {
    // Observability must never take down a successful agent request.
  }
}

export async function groqRequest(env, requestInit, options = {}) {
  const fetcher = options.fetchImpl || fetch;
  const wait = options.sleepImpl || sleep;
  const attempts = options.maxAttempts || MAX_ATTEMPTS;
  const operation = options.operation || "chat";
  let lastError;
  // Conservative best-effort guard against exhausting the provider's daily free quota.
  // KV is eventually consistent, so this is a soft ceiling rather than a billing-grade limiter.
  try {
    const day = new Date().toISOString().slice(0, 10);
    const daily = await env.ASTER_MEMORY.get("ops:metrics:" + day, "json");
    if ((daily?.totalTokens || 0) >= 160000 || (daily?.requests || 0) >= 150) {
      return Response.json({ error: "Aster reached its daily safety limit and paused AI requests to preserve the remaining provider quota. It will resume after the UTC day resets." }, { status: 429 });
    }
  } catch {}
  for (let attempt = 0; attempt < attempts; attempt++) {
    const started = Date.now();
    try {
      const headers = new Headers(requestInit.headers || {});
      headers.set("Authorization", "Bearer " + env.GROQ_API_KEY);
      if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
      if (!headers.has("User-Agent")) headers.set("User-Agent", "AsterPersonalAgent/1.0");
      const response = await fetcher(GROQ_URL, { ...requestInit, method: "POST", headers });
      const latencyMs = Date.now() - started;
      const usage = await response.clone().json().then(data => data?.usage || {}).catch(() => ({}));
      const usageMetrics = { totalTokens: Number(usage.total_tokens) || 0, promptTokens: Number(usage.prompt_tokens) || 0, completionTokens: Number(usage.completion_tokens) || 0 };
      const transient = [408, 409, 425, 429, 500, 502, 503, 504].includes(response.status);
      if (response.ok || !transient || attempt === attempts - 1) {
        await recordMetric(env, { operation, status: response.status, ok: response.ok, latencyMs, retry: attempt > 0, ...usageMetrics });
        return response;
      }
      const decision = response.status === 429
        ? await retryDecision(response, attempt)
        : { retry: true, reason: "transient_server_error", delayMs: Math.min(500 * (2 ** attempt), MAX_AUTOMATIC_WAIT_MS) };
      if (!decision.retry) {
        await recordMetric(env, {
          operation, status: response.status, ok: false, latencyMs, retry: false,
          retrySkipped: true, retryReason: decision.reason, retryAfterMs: decision.delayMs,
          quotaExhausted: decision.reason === "quota_exhausted", ...usageMetrics
        });
        return response;
      }
      await recordMetric(env, {
        operation, status: response.status, ok: false, latencyMs, retry: true,
        retryReason: decision.reason, retryAfterMs: decision.delayMs, ...usageMetrics
      });
      await wait(decision.delayMs);
    } catch (error) {
      lastError = error;
      const latencyMs = Date.now() - started;
      await recordMetric(env, { operation, status: 0, ok: false, latencyMs, retry: attempt > 0 });
      if (attempt === attempts - 1) throw error;
      await wait(Math.min(500 * (2 ** attempt), MAX_AUTOMATIC_WAIT_MS));
    }
  }
  throw lastError || new Error("Groq request failed.");
}

export async function cachedJson(env, key, ttlSeconds, loader) {
  const cacheKey = "cache:" + key;
  try {
    const cached = await env.ASTER_MEMORY.get(cacheKey, "json");
    if (cached && cached.expiresAt > Date.now()) return { value: cached.value, cached: true };
  } catch {}
  const value = await loader();
  try {
    await env.ASTER_MEMORY.put(cacheKey, JSON.stringify({ value, expiresAt: Date.now() + ttlSeconds * 1000 }), { expirationTtl: ttlSeconds });
  } catch {}
  return { value, cached: false };
}

export async function readOperationalMetrics(env) {
  const day = new Date().toISOString().slice(0, 10);
  const [metrics, events] = await Promise.all([
    env.ASTER_MEMORY.get("ops:metrics:" + day, "json"),
    env.ASTER_MEMORY.get("ops:events:" + day, "json")
  ]);
  return { date: day, metrics: metrics || { requests: 0, successes: 0, errors: 0, rateLimits: 0, retries: 0, retrySkipped: 0, quotaExhausted: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0, averageLatencyMs: 0 }, recentEvents: events || [] };
}
