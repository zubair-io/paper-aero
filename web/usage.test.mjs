import assert from "node:assert/strict";
import { build } from "esbuild";

const result = await build({
  entryPoints: ["usage.ts"],
  bundle: true,
  write: false,
  format: "esm",
});
const source = result.outputFiles[0].text;
const url =
  "data:text/javascript;base64," + Buffer.from(source).toString("base64");
const { summarize } = await import(url);

function usage(overrides = {}) {
  return {
    endpoint_id: "ep",
    model: "alpha",
    session_id: "session",
    input: 0,
    output: 0,
    cached: 0,
    ms: 0,
    usd: null,
    outcome: "unknown",
    ...overrides,
  };
}

function group(summaries, model) {
  const summary = summaries.find((item) => item.model === model);
  assert.ok(summary, `missing summary for ${model}`);
  return summary;
}

// Empty input produces no groups.
assert.deepEqual(summarize([]), []);

// Synthetic rows aggregate by endpoint/model; cached input is a subset of input.
assert.deepEqual(
  summarize([
    usage({
      session_id: "s1",
      input: 120,
      output: 30,
      cached: 20,
      ms: 1000,
      usd: 0.5,
      outcome: "passed",
    }),
    usage({
      session_id: "s2",
      input: 80,
      output: 20,
      cached: 10,
      ms: 500,
      usd: 0.25,
      outcome: "passed",
    }),
  ]),
  [
    {
      endpoint_id: "ep",
      model: "alpha",
      requests: 2,
      sessions: 2,
      verified_sessions: 2,
      passed_sessions: 2,
      input_tokens: 200,
      output_tokens: 50,
      cached_tokens: 30,
      total_tokens: 250,
      total_ms: 1500,
      known_usd: 0.75,
      unknown_price_count: 0,
      mean_latency_ms: 750,
      output_tokens_per_sec: (50 * 1000) / 1500,
      quality: 1,
    },
  ],
);

// Switching models within one session keeps per-model session counts and outcomes.
const switched = summarize([
  usage({
    model: "alpha",
    session_id: "shared",
    input: 10,
    output: 5,
    ms: 100,
    usd: 1,
    outcome: "passed",
  }),
  usage({
    model: "beta",
    session_id: "shared",
    input: 20,
    output: 7,
    ms: 200,
    usd: 2,
    outcome: "failed",
  }),
  usage({ model: "alpha", session_id: "shared", input: 1, output: 1 }),
]);
assert.equal(switched.length, 2);
const alpha = group(switched, "alpha");
assert.equal(alpha.requests, 2);
assert.equal(alpha.sessions, 1);
assert.equal(alpha.verified_sessions, 1);
assert.equal(alpha.passed_sessions, 1);
assert.equal(alpha.quality, 1);
const beta = group(switched, "beta");
assert.equal(beta.sessions, 1);
assert.equal(beta.verified_sessions, 1);
assert.equal(beta.passed_sessions, 0);
assert.equal(beta.quality, 0);

// Null prices are missing; a zero price is known and still contributes no cost.
const [priced] = summarize([
  usage({ usd: 1.25 }),
  usage({ usd: null }),
  usage({ usd: 0 }),
]);
assert.equal(priced.requests, 3);
assert.equal(priced.known_usd, 1.25);
assert.equal(priced.unknown_price_count, 1);

// The last passed/failed outcome wins in input order; unknown outcomes do not verify.
const [outcomes] = summarize([
  usage({ session_id: "pass-then-fail", outcome: "passed" }),
  usage({ session_id: "pass-then-fail", outcome: "failed" }),
  usage({ session_id: "fail-then-pass", outcome: "failed" }),
  usage({ session_id: "fail-then-pass", outcome: "passed" }),
  usage({ session_id: "unknown-only", outcome: "unknown" }),
  usage({ session_id: "pass-then-unknown", outcome: "passed" }),
  usage({ session_id: "pass-then-unknown", outcome: "unknown" }),
]);
assert.equal(outcomes.sessions, 4);
assert.equal(outcomes.verified_sessions, 3);
assert.equal(outcomes.passed_sessions, 2);
assert.equal(outcomes.quality, 2 / 3);

// Throughput is zero without duration, and unverified groups have null quality.
const edgeCases = summarize([
  usage({ model: "no-duration", output: 123, ms: 0 }),
  usage({ model: "unverified", outcome: "unknown" }),
  usage({ model: "unverified", outcome: "still-unknown" }),
]);
const noDuration = group(edgeCases, "no-duration");
assert.equal(noDuration.total_ms, 0);
assert.equal(noDuration.mean_latency_ms, 0);
assert.equal(noDuration.output_tokens_per_sec, 0);
assert.equal(noDuration.quality, null);
const unverified = group(edgeCases, "unverified");
assert.equal(unverified.sessions, 1);
assert.equal(unverified.verified_sessions, 0);
assert.equal(unverified.passed_sessions, 0);
assert.equal(unverified.quality, null);

console.log("usage.test.mjs: all assertions passed");
