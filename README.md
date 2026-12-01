# Stream windowing visualizer

[![CI + Pages](https://github.com/kazirezwan/stream-windowing-visualizer/actions/workflows/ci-pages.yml/badge.svg)](https://github.com/kazirezwan/stream-windowing-visualizer/actions/workflows/ci-pages.yml)

**Live demo:** https://kazirezwan.github.io/stream-windowing-visualizer/

An interactive, deterministic simulation of the hardest idea in stream processing: events happen at
**event time** but arrive at the processor later and out of order, so a streaming job must decide *when*
a window's result is complete enough to emit. The page lets you move the knobs a Flink / Beam / Kafka
Streams job exposes and immediately see the trade-off between **latency**, **completeness** and
**dropped data**.

## What the engine implements (`src/engine.js`)

- **Windows:** tumbling, sliding (an event belongs to `size/slide` windows) and per-key **session** windows
  that merge when events fall within the gap — including a late event that bridges two sessions.
- **Watermark:** bounded out-of-orderness, `max(event time seen) − bound`, monotonic.
- **Triggers:** a window fires `ON_TIME` when the watermark passes its end; events for a fired window
  within **allowed lateness** produce `LATE_UPDATE` emissions; later events are dropped to a side output;
  open windows flush `END_OF_STREAM`.
- **Ground truth and metrics:** the same windows computed in batch over complete data, so every run reports
  completeness at first fire, windows exactly right after updates, dropped events, mean firing latency,
  and the error you would get by bucketing on **processing time** instead.
- **Reproducible input:** seeded PRNG (mulberry32), exponential inter-arrival times, uniform network delay
  plus a configurable share of stragglers.

Everything is plain ES modules with no dependencies; the browser UI imports the same file the tests use.

## Things to try on the live page

| Change | What you should see |
|---|---|
| Out-of-orderness 0 s | lowest latency, many dropped events, windows wrong |
| Out-of-orderness ≥ max delay | on-time results become exact except for stragglers |
| Allowed lateness 20 s | stragglers turn orange (late updates) and final results become exact |
| Window type → session | windows become per-key activity bursts of varying length |

## Tests

`npm test` runs 10 cases with `node --test` (CI on Node 20/22/24): window assignment, in-order equals batch,
out-of-order drop vs tolerance, late updates, watermark monotonicity, session merging (including a bridging
late event), exact results when the bound covers the delay, and the latency/completeness trade-off. Pages is
deployed only after tests pass.

## Related

The production-style counterpart is [streaming-pipeline-kafka](https://github.com/kazirezwan/streaming-pipeline-kafka)
(Kafka, event-time windows, exactly-once sink). This repo isolates the windowing semantics so they can be explored visually.

MIT licence.
