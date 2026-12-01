// Event-time stream processing engine: tumbling / sliding / session windows,
// bounded-out-of-orderness watermarks, allowed lateness and late-update emissions.
// Pure functions, no dependencies: the same file runs in the browser and in `node --test`.

/** Small deterministic PRNG so every simulation is reproducible from a seed. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate a stream of events. Event time advances by exponential inter-arrival gaps; each event reaches the
 * processor after a network delay drawn uniformly from [0, maxDelay]; a `lateFraction` of events are
 * additionally held back by `lateDelay` (think: a phone that was offline). Returned in ARRIVAL order.
 */
export function generateEvents({ n = 200, ratePerSec = 2, keys = ["a"], maxDelay = 2000, lateFraction = 0.05, lateDelay = 15000, seed = 7 } = {}) {
  const rnd = mulberry32(seed);
  const events = [];
  let t = 0;
  for (let i = 0; i < n; i++) {
    t += Math.round((-Math.log(1 - rnd()) / ratePerSec) * 1000);
    let delay = Math.round(rnd() * maxDelay);
    const straggler = rnd() < lateFraction;
    if (straggler) delay += lateDelay;
    events.push({ id: i, key: keys[Math.floor(rnd() * keys.length)], eventTime: t, arrivalTime: t + delay, value: 1 + Math.floor(rnd() * 9), straggler });
  }
  return events.sort((x, y) => x.arrivalTime - y.arrivalTime || x.id - y.id);
}

/** Fixed windows that contain time t: tumbling = sliding with slide == size. */
export function windowsFor(t, { type, size, slide }) {
  if (type === "tumbling") slide = size;
  const out = [];
  const lastStart = Math.floor(t / slide) * slide;
  for (let start = lastStart; start > t - size; start -= slide) out.push({ start, end: start + size });
  return out.reverse();
}

/**
 * Process events in arrival order.
 * - watermark = max event time seen - outOfOrderness (never decreases)
 * - a window fires when watermark >= window end            -> emission kind ON_TIME
 * - an event for an already-fired window is accepted while watermark < end + allowedLateness
 *   and produces an updated result                          -> kind LATE_UPDATE
 * - otherwise the event is dropped (reported as a side output)
 * - remaining windows are flushed at the end of the stream  -> kind END_OF_STREAM
 */
export function processStream(events, { window, outOfOrderness = 0, allowedLateness = 0 }) {
  let watermark = -Infinity, maxSeen = -Infinity;
  const state = new Map(); // id -> {key,start,end,sum,count,fired}
  const emissions = [], dropped = [], watermarkTrace = [], eventStatus = new Map();
  const wid = (k, s, e) => `${k}|${s}|${e}`;

  const emit = (w, kind, at) => emissions.push({ key: w.key, start: w.start, end: w.end, sum: w.sum, count: w.count, kind, emittedAt: at, watermark });

  const fireAndPurge = (at) => {
    for (const [id, w] of [...state].sort((a, b) => a[1].end - b[1].end)) {
      if (!w.fired && watermark >= w.end) { w.fired = true; emit(w, "ON_TIME", at); }
      if (w.fired && watermark >= w.end + allowedLateness) state.delete(id);
    }
  };

  for (const ev of events) {
    const at = ev.arrivalTime;
    let windows;
    if (window.type === "session") {
      windows = sessionAssign(state, ev, window.gap, watermark, allowedLateness);
      if (windows === null) { dropped.push(ev); eventStatus.set(ev.id, "dropped"); advance(); continue; }
    } else {
      windows = windowsFor(ev.eventTime, window).map((w) => ({ ...w, key: ev.key }));
    }
    let late = false, accepted = 0;
    for (const w of windows) {
      const id = wid(w.key, w.start, w.end);
      if (watermark >= w.end + allowedLateness) continue; // window already purged: too late for this one
      let s = state.get(id);
      if (!s) { s = { key: w.key, start: w.start, end: w.end, sum: 0, count: 0, fired: watermark >= w.end }; state.set(id, s); }
      s.sum += ev.value; s.count += 1; accepted++;
      if (s.fired) { late = true; emit(s, "LATE_UPDATE", at); }
    }
    if (!accepted) { dropped.push(ev); eventStatus.set(ev.id, "dropped"); }
    else eventStatus.set(ev.id, late ? "late" : "on_time");
    advance();

    function advance() {
      maxSeen = Math.max(maxSeen, ev.eventTime);
      const next = maxSeen - outOfOrderness;
      if (next > watermark) { watermark = next; fireAndPurge(at); }
      watermarkTrace.push({ arrivalTime: at, watermark });
    }
  }
  const endAt = events.length ? events[events.length - 1].arrivalTime : 0;
  for (const w of [...state.values()].sort((a, b) => a.end - b.end)) if (!w.fired) emit(w, "END_OF_STREAM", endAt);
  return { emissions, dropped, watermarkTrace, eventStatus };
}

/** Session windows: merge the event into overlapping sessions of the same key ([t, t+gap)). */
function sessionAssign(state, ev, gap, watermark, allowedLateness) {
  let start = ev.eventTime, end = ev.eventTime + gap, sum = 0, count = 0, fired = false;
  const merged = [];
  for (const [id, w] of state) {
    if (w.key === ev.key && w.start < end && start < w.end) {
      merged.push(id); start = Math.min(start, w.start); end = Math.max(end, w.end);
      sum += w.sum; count += w.count; fired = fired || w.fired;
    }
  }
  if (!merged.length && watermark >= end + allowedLateness) return null; // would open a session that is already closed
  for (const id of merged) state.delete(id);
  const id = `${ev.key}|${start}|${end}`;
  state.set(id, { key: ev.key, start, end, sum, count, fired: fired || watermark >= end });
  return [{ key: ev.key, start, end }];
}

/** Ground truth: the same windows computed in batch over the complete data (event time, no lateness). */
export function batchTruth(events, window) {
  const sorted = [...events].sort((a, b) => a.eventTime - b.eventTime);
  if (window.type === "session") {
    const res = new Map(), open = new Map();
    for (const ev of sorted) {
      const cur = open.get(ev.key);
      if (cur && ev.eventTime < cur.end) { cur.end = Math.max(cur.end, ev.eventTime + window.gap); cur.sum += ev.value; cur.count++; }
      else { if (cur) res.set(`${cur.key}|${cur.start}|${cur.end}`, cur); open.set(ev.key, { key: ev.key, start: ev.eventTime, end: ev.eventTime + window.gap, sum: ev.value, count: 1 }); }
    }
    for (const cur of open.values()) res.set(`${cur.key}|${cur.start}|${cur.end}`, cur);
    return res;
  }
  const res = new Map();
  for (const ev of sorted) for (const w of windowsFor(ev.eventTime, window)) {
    const id = `${ev.key}|${w.start}|${w.end}`;
    const r = res.get(id) || { key: ev.key, start: w.start, end: w.end, sum: 0, count: 0 };
    r.sum += ev.value; r.count++; res.set(id, r);
  }
  return res;
}

/** Processing-time baseline: bucket by ARRIVAL time instead of event time (what naive pipelines do). */
export function processingTimeCounts(events, window) {
  const w = window.type === "session" ? { type: "tumbling", size: window.gap } : window;
  const res = new Map();
  for (const ev of events) for (const x of windowsFor(ev.arrivalTime, w)) {
    const id = `${ev.key}|${x.start}|${x.end}`;
    const r = res.get(id) || { key: ev.key, start: x.start, end: x.end, sum: 0, count: 0 };
    r.sum += ev.value; r.count++; res.set(id, r);
  }
  return res;
}

/** Summary metrics comparing streaming output with the batch truth. */
export function evaluate(events, config) {
  const out = processStream(events, config);
  const truth = batchTruth(events, config.window);
  const firstById = new Map(), finalById = new Map();
  for (const e of out.emissions) {
    const id = `${e.key}|${e.start}|${e.end}`;
    if (!firstById.has(id)) firstById.set(id, e);
    finalById.set(id, e);
  }
  let firstCorrect = 0, finalCorrect = 0, latencySum = 0, latencyN = 0, truthCount = 0, firstCount = 0;
  for (const [id, t] of truth) {
    truthCount += t.count;
    const f = firstById.get(id), z = finalById.get(id);
    if (f) { firstCount += f.count; if (f.count === t.count) firstCorrect++; if (f.kind === "ON_TIME") { latencySum += f.emittedAt - t.end; latencyN++; } }
    if (z && z.count === t.count && z.sum === t.sum) finalCorrect++;
  }
  const pt = processingTimeCounts(events, config.window);
  let ptAbsErr = 0;
  for (const [id, t] of truth) ptAbsErr += Math.abs((pt.get(id)?.count || 0) - t.count);
  return {
    ...out, truth,
    metrics: {
      events: events.length,
      windows: truth.size,
      dropped: out.dropped.length,
      lateUpdates: out.emissions.filter((e) => e.kind === "LATE_UPDATE").length,
      firstFireExactWindows: firstCorrect,
      finalExactWindows: finalCorrect,
      firstFireCompleteness: truthCount ? firstCount / truthCount : 1,
      meanOnTimeLatencyMs: latencyN ? latencySum / latencyN : 0,
      processingTimeAbsError: ptAbsErr,
    },
  };
}
