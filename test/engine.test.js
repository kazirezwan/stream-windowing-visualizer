import { test } from "node:test";
import assert from "node:assert/strict";
import { generateEvents, windowsFor, processStream, batchTruth, evaluate, mulberry32 } from "../src/engine.js";

const ev = (id, eventTime, arrivalTime, key = "a", value = 1) => ({ id, key, eventTime, arrivalTime, value });

test("PRNG and generator are deterministic for a seed", () => {
  assert.equal(mulberry32(1)(), mulberry32(1)());
  assert.deepEqual(generateEvents({ seed: 3, n: 50 }), generateEvents({ seed: 3, n: 50 }));
  const e = generateEvents({ seed: 3, n: 50 });
  for (let i = 1; i < e.length; i++) assert.ok(e[i].arrivalTime >= e[i - 1].arrivalTime);
});

test("tumbling and sliding window assignment", () => {
  assert.deepEqual(windowsFor(12_500, { type: "tumbling", size: 10_000 }), [{ start: 10_000, end: 20_000 }]);
  const sl = windowsFor(12_500, { type: "sliding", size: 10_000, slide: 5_000 });
  assert.deepEqual(sl, [{ start: 5_000, end: 15_000 }, { start: 10_000, end: 20_000 }]);
  assert.equal(windowsFor(7, { type: "sliding", size: 30, slide: 10 }).length, 3);
});

test("in-order stream with zero out-of-orderness equals the batch truth", () => {
  const events = [ev(0, 1000, 1000), ev(1, 4000, 4000), ev(2, 11000, 11000), ev(3, 25000, 25000)];
  const { emissions } = processStream(events, { window: { type: "tumbling", size: 10000 } });
  assert.deepEqual(emissions.map((e) => [e.start, e.count, e.kind]), [[0, 2, "ON_TIME"], [10000, 1, "ON_TIME"], [20000, 1, "END_OF_STREAM"]]);
});

test("out-of-order event: dropped with no tolerance, counted with enough out-of-orderness", () => {
  // event 2 (t=9s) arrives after event 1 (t=12s) has pushed the watermark past 10s
  const events = [ev(0, 1000, 1000), ev(1, 12000, 12000), ev(2, 9000, 12500), ev(3, 30000, 30000)];
  const strict = processStream(events, { window: { type: "tumbling", size: 10000 }, outOfOrderness: 0 });
  assert.equal(strict.dropped.length, 1);
  assert.equal(strict.emissions.find((e) => e.start === 0).count, 1);
  const tolerant = processStream(events, { window: { type: "tumbling", size: 10000 }, outOfOrderness: 5000 });
  assert.equal(tolerant.dropped.length, 0);
  assert.equal(tolerant.emissions.find((e) => e.start === 0).count, 2);
});

test("allowed lateness turns a dropped event into a LATE_UPDATE", () => {
  const events = [ev(0, 1000, 1000), ev(1, 12000, 12000), ev(2, 9000, 12500), ev(3, 40000, 40000)];
  const r = processStream(events, { window: { type: "tumbling", size: 10000 }, outOfOrderness: 0, allowedLateness: 5000 });
  assert.equal(r.dropped.length, 0);
  const w0 = r.emissions.filter((e) => e.start === 0);
  assert.deepEqual(w0.map((e) => [e.kind, e.count]), [["ON_TIME", 1], ["LATE_UPDATE", 2]]);
  assert.equal(r.eventStatus.get(2), "late");
});

test("watermark never decreases", () => {
  const events = generateEvents({ seed: 11, n: 300, maxDelay: 5000, lateFraction: 0.2 });
  const { watermarkTrace } = processStream(events, { window: { type: "tumbling", size: 10000 }, outOfOrderness: 2000 });
  for (let i = 1; i < watermarkTrace.length; i++) assert.ok(watermarkTrace[i].watermark >= watermarkTrace[i - 1].watermark);
});

test("session windows merge events closer than the gap, per key", () => {
  const events = [ev(0, 0, 0, "a"), ev(1, 3000, 3000, "a"), ev(2, 1000, 1000, "b"), ev(3, 20000, 20000, "a")];
  const truth = [...batchTruth(events, { type: "session", gap: 5000 }).values()].map((w) => [w.key, w.start, w.end, w.count]);
  assert.deepEqual(truth.sort(), [["a", 0, 8000, 2], ["a", 20000, 25000, 1], ["b", 1000, 6000, 1]].sort());
  const { emissions } = processStream(events, { window: { type: "session", gap: 5000 } });
  const a0 = emissions.find((e) => e.key === "a" && e.start === 0);
  assert.equal(a0.end, 8000); assert.equal(a0.count, 2);
});

test("a late event that bridges two sessions merges them", () => {
  const events = [ev(0, 0, 0), ev(1, 8000, 8000), ev(2, 4000, 8500)];
  const { emissions } = processStream(events, { window: { type: "session", gap: 5000 }, outOfOrderness: 10000 });
  const last = emissions.at(-1);
  assert.deepEqual([last.start, last.end, last.count], [0, 13000, 3]);
});

test("with tolerance above the max delay every window's final result is exact", () => {
  const events = generateEvents({ seed: 5, n: 400, maxDelay: 3000, lateFraction: 0 });
  const r = evaluate(events, { window: { type: "tumbling", size: 10000 }, outOfOrderness: 3000 });
  assert.equal(r.metrics.dropped, 0);
  assert.equal(r.metrics.finalExactWindows, r.metrics.windows);
  assert.equal(r.metrics.firstFireCompleteness, 1);
});

test("stragglers beyond lateness are dropped; tighter watermark lowers latency but completeness too", () => {
  const events = generateEvents({ seed: 9, n: 500, maxDelay: 4000, lateFraction: 0.1, lateDelay: 30000 });
  const tight = evaluate(events, { window: { type: "tumbling", size: 10000 }, outOfOrderness: 500 });
  const loose = evaluate(events, { window: { type: "tumbling", size: 10000 }, outOfOrderness: 4000, allowedLateness: 40000 });
  assert.ok(tight.metrics.dropped > 0);
  assert.equal(loose.metrics.dropped, 0);
  assert.ok(tight.metrics.meanOnTimeLatencyMs < loose.metrics.meanOnTimeLatencyMs);
  assert.ok(tight.metrics.firstFireCompleteness < loose.metrics.firstFireCompleteness);
  assert.equal(loose.metrics.finalExactWindows, loose.metrics.windows);
});
