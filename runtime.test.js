import test from "node:test";
import assert from "node:assert/strict";
import { groqRequest, cachedJson } from "./runtime.js";

function fakeEnv() {
  const store = new Map();
  return { GROQ_API_KEY: "test-only", ASTER_MEMORY: {
    async get(key, type) { const value = store.get(key); return value === undefined ? null : type === "json" ? JSON.parse(value) : value; },
    async put(key, value) { store.set(key, value); },
    async delete(key) { store.delete(key); }
  }};
}
const response = (status, body = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("retries a short 429 using exponential backoff and recovers", async () => {
  const env = fakeEnv(); let calls = 0; const waits = [];
  const result = await groqRequest(env, {}, {
    fetchImpl: async () => (++calls === 1 ? response(429, { error: { message: "busy" } }) : response(200, { choices: [] })),
    sleepImpl: async ms => waits.push(ms)
  });
  assert.equal(result.status, 200);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [500]);
});

test("does not hammer Groq when quota reset is far away", async () => {
  const env = fakeEnv(); let calls = 0;
  const result = await groqRequest(env, {}, {
    fetchImpl: async () => { calls++; return response(429, { error: { message: "try again in 2m" } }); },
    sleepImpl: async () => assert.fail("must not sleep for a long quota reset")
  });
  assert.equal(result.status, 429);
  assert.equal(calls, 1);
});

test("retries transient server errors but not permanent client errors", async () => {
  const env = fakeEnv(); let calls = 0;
  const recovered = await groqRequest(env, {}, {
    fetchImpl: async () => (++calls === 1 ? response(503) : response(200)),
    sleepImpl: async () => {}
  });
  assert.equal(recovered.status, 200);
  calls = 0;
  const rejected = await groqRequest(env, {}, {
    fetchImpl: async () => { calls++; return response(400); },
    sleepImpl: async () => {}
  });
  assert.equal(rejected.status, 400);
  assert.equal(calls, 1);
});

test("caches reusable retrieval results", async () => {
  const env = fakeEnv(); let loads = 0;
  const first = await cachedJson(env, "test-query", 60, async () => ({ items: ++loads }));
  const second = await cachedJson(env, "test-query", 60, async () => ({ items: ++loads }));
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.deepEqual(second.value, { items: 1 });
  assert.equal(loads, 1);
});
