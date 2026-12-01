import { generateEvents, evaluate } from "./lib/engine.js";

const NS = "http://www.w3.org/2000/svg";
const params = [
  { id: "type", label: "Window type", kind: "select", options: ["tumbling", "sliding", "session"], value: "tumbling" },
  { id: "size", label: "Window size (s)", min: 2, max: 60, step: 1, value: 10 },
  { id: "slide", label: "Slide (s, sliding only)", min: 1, max: 30, step: 1, value: 5 },
  { id: "gap", label: "Session gap (s)", min: 1, max: 30, step: 1, value: 4 },
  { id: "ooo", label: "Watermark out-of-orderness (s)", min: 0, max: 20, step: 0.5, value: 2 },
  { id: "lateness", label: "Allowed lateness (s)", min: 0, max: 60, step: 1, value: 10 },
  { id: "delay", label: "Max network delay (s)", min: 0, max: 20, step: 0.5, value: 3 },
  { id: "stragglers", label: "Straggler share (%)", min: 0, max: 30, step: 1, value: 6 },
  { id: "n", label: "Events", min: 30, max: 600, step: 10, value: 160 },
  { id: "seed", label: "Random seed", min: 1, max: 99, step: 1, value: 7 },
];
const box = document.getElementById("controls");
for (const p of params) {
  const wrap = document.createElement("div");
  if (p.kind === "select") {
    wrap.innerHTML = `<label>${p.label}<br><select id="${p.id}">${p.options.map((o) => `<option>${o}</option>`).join("")}</select></label>`;
  } else {
    wrap.innerHTML = `<label>${p.label}: <output id="${p.id}-o">${p.value}</output><input type="range" id="${p.id}" min="${p.min}" max="${p.max}" step="${p.step}" value="${p.value}"></label>`;
  }
  box.append(wrap);
}
const v = (id) => { const e = document.getElementById(id); return e.tagName === "SELECT" ? e.value : +e.value; };
box.addEventListener("input", (e) => { const o = document.getElementById(e.target.id + "-o"); if (o) o.textContent = e.target.value; render(); });

function render() {
  const window = { type: v("type"), size: v("size") * 1000, slide: v("slide") * 1000, gap: v("gap") * 1000 };
  const events = generateEvents({ n: v("n"), ratePerSec: 2, maxDelay: v("delay") * 1000, lateFraction: v("stragglers") / 100, lateDelay: 15000, seed: v("seed") });
  const r = evaluate(events, { window, outOfOrderness: v("ooo") * 1000, allowedLateness: v("lateness") * 1000 });
  kpis(r.metrics);
  plot(events, r, window);
  table(r);
}

function kpis(m) {
  const pct = (x) => (100 * x).toFixed(1) + "%";
  const items = [
    [pct(m.firstFireCompleteness), "of events counted when windows first fire"],
    [`${m.finalExactWindows}/${m.windows}`, "windows exactly right after late updates"],
    [m.dropped, "events dropped (too late)"],
    [m.lateUpdates, "late-update emissions"],
    [(m.meanOnTimeLatencyMs / 1000).toFixed(2) + " s", "mean wait after window end before firing"],
    [m.processingTimeAbsError, "count error if you used processing time"],
  ];
  document.getElementById("kpis").innerHTML = items.map(([b, s]) => `<div class="kpi"><b>${b}</b><span>${s}</span></div>`).join("");
}

function el(tag, attrs, parent) { const n = document.createElementNS(NS, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); parent?.appendChild(n); return n; }

function plot(events, r, window) {
  const W = 1000, H = 520, m = { l: 56, r: 14, t: 70, b: 34 };
  const xMax = Math.max(...events.map((e) => e.eventTime)) + 1000;
  const yMax = Math.max(...events.map((e) => e.arrivalTime)) + 1000;
  const X = (t) => m.l + (t / xMax) * (W - m.l - m.r), Y = (t) => m.t + (t / yMax) * (H - m.t - m.b);
  const host = document.getElementById("plot"); host.innerHTML = "";
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "event time versus arrival time" }, host);
  // windows lane
  const wins = [...r.truth.values()].sort((a, b) => a.start - b.start);
  const lanes = window.type === "sliding" ? Math.ceil(window.size / window.slide) : 1;
  wins.forEach((w, i) => {
    const lane = window.type === "sliding" ? Math.round(w.start / window.slide) % lanes : i % 2;
    const lh = 50 / Math.max(lanes, 2);
    el("rect", { x: X(Math.max(w.start, 0)), y: 8 + lane * lh, width: Math.max(X(w.end) - X(Math.max(w.start, 0)) - 1, 1), height: lh - 2, rx: 2, fill: "var(--s6)", opacity: 0.35 }, svg);
  });
  // axes
  const stepS = [1, 2, 5, 10, 15, 20, 30, 60, 120, 300].find((s) => xMax / 1000 / s <= 12) || 600;
  for (let t = 0; t <= xMax; t += stepS * 1000) {
    el("line", { x1: X(t), x2: X(t), y1: m.t, y2: H - m.b, stroke: "var(--line)" }, svg);
    el("text", { x: X(t), y: H - 12, "text-anchor": "middle", "font-size": 11, fill: "var(--muted)" }, svg).textContent = `${Math.round(t / 1000)}s`;
  }
  el("text", { x: W - m.r, y: H - 2, "text-anchor": "end", "font-size": 11, fill: "var(--muted)" }, svg).textContent = "event time →";
  el("text", { x: 4, y: m.t - 6, "font-size": 11, fill: "var(--muted)" }, svg).textContent = "arrival ↓";
  // ideal line (no delay)
  el("line", { x1: X(0), y1: Y(0), x2: X(Math.min(xMax, yMax)), y2: Y(Math.min(xMax, yMax)), stroke: "var(--muted)", "stroke-dasharray": "2 4", opacity: 0.6 }, svg);
  // watermark step line
  const pts = r.watermarkTrace.filter((p) => Number.isFinite(p.watermark));
  if (pts.length) {
    const d = pts.map((p, i) => `${i ? "L" : "M"}${X(Math.max(p.watermark, 0)).toFixed(1)},${Y(p.arrivalTime).toFixed(1)}`).join("");
    el("path", { d, fill: "none", stroke: "var(--s5)", "stroke-width": 2, "stroke-dasharray": "6 4" }, svg);
  }
  // events
  for (const e of events) {
    const st = r.eventStatus.get(e.id);
    const c = el("circle", { cx: X(e.eventTime), cy: Y(e.arrivalTime), r: 3.6, class: st === "dropped" ? "dot-drop" : st === "late" ? "dot-late" : "dot-on" }, svg);
    el("title", {}, c).textContent = `event #${e.id} key=${e.key}\nevent time ${(e.eventTime / 1000).toFixed(1)}s, arrived ${(e.arrivalTime / 1000).toFixed(1)}s (${((e.arrivalTime - e.eventTime) / 1000).toFixed(1)}s late)\nstatus: ${st}`;
  }
}

function table(r) {
  const byId = new Map();
  for (const e of r.emissions) {
    const id = `${e.key}|${e.start}|${e.end}`;
    const x = byId.get(id) || { first: e, final: e, n: 0 }; x.final = e; x.n++; byId.set(id, x);
  }
  const rows = [...r.truth.entries()].sort((a, b) => a[1].start - b[1].start).map(([id, t]) => {
    const x = byId.get(id);
    const ok = x && x.final.count === t.count;
    return `<tr><td>[${t.start / 1000}s, ${t.end / 1000}s)</td><td class="num">${t.count}</td><td class="num">${x ? x.first.count : "—"}</td><td class="num">${x ? x.final.count : "—"}</td><td>${x ? x.first.kind : "never emitted"}</td><td class="num">${x ? x.n - 1 : 0}</td><td>${ok ? '<span class="badge b-good">exact</span>' : '<span class="badge b-bad">off</span>'}</td></tr>`;
  });
  document.getElementById("table").innerHTML = `<thead><tr><th>window</th><th class="num">truth</th><th class="num">first emission</th><th class="num">final</th><th>first emitted as</th><th class="num">late updates</th><th></th></tr></thead><tbody>${rows.join("")}</tbody>`;
}
render();
