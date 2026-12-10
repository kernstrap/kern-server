// LOCAL PATCH 175: the Engine section. How every algorithm works (engine-catalog.json, served plain: it holds no
// figures from the wearer's data), the values in force (/api/v1/learned), and the fitting job's Engine report
// (/api/v1/engine, sealed like the vault: the recent nights traced step by step, the step split, the
// battery, the fit, the told nights, test results and notes). Loaded before app.js, whose
// helpers (h, s, card, row, api, ...) it uses when a view runs.
"use strict";

const ENGINE_GROUPS = [["sleep", "Sleep", "sleep"], ["heart", "Heart and recovery", "heart"],
  ["energy", "Energy and movement", "energy"], ["body", "Body and strap", "vitals"], ["learning", "Learning", "accent"]];
const ENGINE_STATUS = { live: "In force", learn: "Learns nightly", shadow: "Shadow", you: "Set by you" };
const ENGINE_SOURCE = { fixed: "fixed", learned: "learned", you: "set by you", upstream: "upstream" };
// The dashboard series an algorithm's output shows up in (KernSync's trend ids).
const ENGINE_SERIES = { energy: ["trend:energy", "Active energy", "kcal"], energy_resting: ["trend:energy_resting", "Resting energy", "kcal"],
  sleep: ["trend:sleep", "Sleep", "min"], rhr: ["trend:rhr", "Resting heart rate", "bpm"], hrv: ["trend:hrv", "Heart rate variability", "ms"],
  rest: ["trend:rest", "Rest", ""], charge: ["trend:charge", "Charge", ""], steps: ["trend:steps", "Steps", ""] };
// The night chain's steps as the trace names them, in order (AnalyticsEngine.kernNightChain).
const CHAIN = [["detect", "Detected"], ["onset", "Micro-motion onset"], ["refine", "Motion-aware wake (off)"],
  ["tail", "Quiet tail"], ["head", "Quiet head"], ["fragments", "Post-alarm fragments"], ["phone", "Phone use"],
  ["wake", "Up and about"], ["stillness", "Awake stillness"], ["edges", "Learned edges"], ["main", "Main night"], ["kept", "Stored on the phone"]];

let engineCatalog = null, engineReport = null, engineReportAt = 0, engineNight = 0;

async function engineData() {
  if (!engineCatalog) {
    const response = await fetch("/engine-catalog.json", { credentials: "same-origin" });
    if (!response.ok) throw new Error("The catalog did not load (" + response.status + ")");
    engineCatalog = await response.json();
  }
  const [learned, sealed] = await Promise.all([fetchJSON("learned").catch(() => ({})), Date.now() - engineReportAt > 60000 ? fetchJSON("engine") : null]);
  if (sealed) {
    if (sealed.box) {
      const key = await storedKey();
      if (!key) throw new Error("locked");
      try { engineReport = Object.assign(await openBox(key, sealed.box, "engine|v1"), { sealedAt: sealed.at }); }
      catch (error) { await forgetKey(); throw new Error("locked"); }
    } else engineReport = null;
    engineReportAt = Date.now();   // only once opened: a locked first try must not hide the report after unlocking
  }
  return { catalog: engineCatalog, learned: (learned && learned.learned && learned.learned.params) || {}, learnedAt: learned && learned.learned && learned.learned.at, report: engineReport };
}

const pill = (status) => h("span", { class: "pill " + status, text: ENGINE_STATUS[status] || status });
const changedText = (a) => (a.changed && a.changed.patch ? "patch " + a.changed.patch + " · " : "upstream · ") + (a.changed && a.changed.date ? dayShort(a.changed.date) : "");
const minutesText = (seconds) => (seconds === 0 ? "0" : (seconds > 0 ? "+" : "−") + whole(Math.abs(seconds) / 60) + " min");
const span = (pair) => (pair ? clock(pair[0]) + " – " + clock(pair[1]) : "none");

function reportLine(report) {
  if (!report) return "No Engine report yet: the fitting job sends one three times a day.";
  const backup = (report.backup.match(/\d{4}-\d{2}-\d{2}/) || [""])[0];
  return "Report " + ago(report.generatedAt) + " · " + (backup ? "backup of " + dayShort(backup) + " · " : "") + "newest strap data " + ago(report.newestData)
    + " · code " + (report.code || "").split(" ")[0];
}

// ---------- the map ----------

async function engineView(id) {
  const data = await engineData();
  if (id) return engineDetail(data, id);
  const { catalog, report } = data;
  const fit = report && report.fitLog && report.fitLog[report.fitLog.length - 1];
  return page("var(--accent)",
    h("div", { class: "topbar" }, h("div", null, h("div", { class: "sub", text: "How Kern works" }), h("h1", { text: "Engine" }))),
    h("p", { class: "lede", text: "Every calculation the app runs: what goes in, what comes out, the values it uses right now, how it was tested and every change to it. The sleep pages trace your recent nights through the real code, step by step." }),
    h("p", { class: "note eng-stamp", text: reportLine(report) }),
    fit && /unreachable|failed/.test(fit) ? h("p", { class: "note eng-warn", text: "Last nightly fit: " + fit.replace(/^\S+ \S+ /, "") }) : null,
    ENGINE_GROUPS.map(([group, title, tint]) => {
      const items = catalog.filter((a) => a.group === group);
      return items.length ? [h("h4", { class: "group", text: title }), h("div", { class: "algos" }, items.map((a) =>
        h("a", { class: "algo", href: "#/engine/" + a.id, style: `--c:var(--${tint})` }, h("b", { text: a.name }), h("p", { text: a.line }),
          h("footer", null, pill(a.status), h("span", { text: a.schedule && group === "learning" ? a.schedule.split("(")[0].trim() : changedText(a) })))))] : null;
    }));
}

// ---------- one algorithm ----------

function valueRows(a, learned) {
  return (a.params || []).map((p) => {
    const live = p.learnedKey && learned[p.learnedKey] != null ? learned[p.learnedKey] : null;
    const shown = p.learnedKey === "edge.on" && live != null ? (live ? "on" : "off") : live != null ? String(live) : p.value;
    return h("tr", null, h("td", null, p.name, p.code ? h("small", { class: "code", text: p.code }) : null),
      h("td", { class: "n wrap", text: shown }),
      h("td", null, h("span", { class: "pill " + (p.source === "learned" ? "learn" : p.source === "you" ? "you" : "plain"), text: ENGINE_SOURCE[p.source] || p.source })));
  });
}

async function engineDetail(data, id) {
  const { catalog, learned, learnedAt, report } = data;
  const a = catalog.find((item) => item.id === id);
  if (!a) return page("var(--accent)", headline("Not Found", "No algorithm called " + id + "."), h("p", { style: "text-align:center" }, h("a", { class: "back", href: "#/engine", text: "Engine" })));
  const tint = "var(--" + (ENGINE_GROUPS.find((g) => g[0] === a.group) || [0, 0, "accent"])[2] + ")";
  const notes = (report && report.notes && report.notes[id]) || {};
  const learnedCount = (a.params || []).filter((p) => p.source === "learned").length;
  const live = await liveBlocks(a, report);
  const stepNotes = a.id === "sleep-window" ? sleepStepNotes(report) : {};
  return page(tint,
    h("div", { class: "crumbs" }, h("a", { href: "#/engine", text: "Engine" }), " › " + (ENGINE_GROUPS.find((g) => g[0] === a.group) || [0, ""])[1]),
    h("div", { class: "topbar" }, h("h1", { text: a.name }), h("span", { class: "pills" }, pill(a.status), learnedCount ? h("span", { class: "pill learn", text: learnedCount + " learned" }) : null)),
    h("p", { class: "lede", text: a.what }),
    h("div", { class: "io" }, h("div", null, h("small", { text: "Goes in" }), (a.inputs || []).map((x) => h("span", { class: "tag", text: x }))),
      h("div", null, h("small", { text: "Feeds" }), (a.feeds || []).map((x) => h("span", { class: "tag", text: x })))),
    h("div", { class: "cards" },
      live,
      wide(card("Step by step", "in the order it runs", h("ol", { class: "steps" }, (a.steps || []).map((step) =>
        h("li", null, step.text, h("small", { text: step.detail }), stepNotes[step.key] ? h("small", { class: "traced", text: stepNotes[step.key] }) : null))))),
      wide(card("Values in force", learnedAt ? "fit " + ago(learnedAt) : "code defaults", h("table", { class: "tbl" },
        h("tr", null, h("th", { text: "Value" }), h("th", { text: "Now" }), h("th", { text: "From" })), valueRows(a, learned)))),
      card("Tested against", notes.tests ? count(notes.tests.length, "test") : "in the sealed report",
        notes.tests && notes.tests.length ? notes.tests.map((t) => h("div", { class: "test" }, h("b", { text: t.method }), h("p", { text: t.result })))
          : h("div", { class: "empty", text: report ? "No test recorded for this one." : "Arrives with the first Engine report." })),
      card("History", "newest first", h("ul", { class: "hist" }, (a.history || []).map((x) =>
        h("li", null, h("time", { text: (x.patch ? x.patch + " · " : "") + (x.date ? dayShort(x.date) : "") }),
          h("div", null, x.text, notes.quotes && x.patch != null && notes.quotes[String(x.patch)] ? h("q", { text: notes.quotes[String(x.patch)] }) : null))))),
      card("In the code", count((a.code || []).length, "file"), h("ul", { class: "files" }, (a.code || []).map((f) => h("li", { text: f }))))));
}

// ---------- live parts, from the report ----------

async function liveBlocks(a, report) {
  const blocks = [];
  if (report) {
    const make = { "sleep-window": sleepTrace, "morning-check": wristCheck, "sleep-stages": stageCompare, "second-stager": stageCompare,
      "morning-question": answersCard, "steps": stepSplit, "battery": batteryCard, "nightly-fit": fitCard, "sleep-replay": goldenCard }[a.id];
    if (make) blocks.push(wide(make(report, a)));
  }
  for (const key of a.metrics || []) {
    const spec = ENGINE_SERIES[key];
    if (!spec) continue;
    try {
      const points = await series(spec[0], 30);
      const format = spec[2] === "min" ? duration : (v) => whole(v) + (spec[2] ? " " + spec[2] : "");
      blocks.push(card(spec[1], "what it gave, 30 days", dayBars(points, { days: 30, tint: "var(--topic)", format, height: 90 })));
    } catch (error) { if (error.message === "locked") throw error; }
  }
  return blocks;
}

function overlapOf(pair, ref) { return Math.max(0, Math.min(pair[1], ref[1]) - Math.max(pair[0], ref[0])); }
function mainOf(sessions, ref) {
  let best = null;
  for (const p of sessions || []) if (overlapOf(p, ref) > 0 && (!best || overlapOf(p, ref) > overlapOf(best, ref))) best = p;
  return best;
}

// The night after every step: the session that covers the final night, and how its edges moved.
function ladder(n) {
  const ref = [n.start, n.end], rows = [];
  const onset = (n.gates || []).map((g) => g.match(/gate=kernMicroMotionOnset leadingMin=(\d+) previousStartTs=(\d+)/)).find(Boolean);
  for (const step of n.steps) {
    const main = mainOf(step.sessions, ref);
    // The onset rule runs inside detection; its gate line keeps the start it replaced.
    if (step.key === "detect" && onset && main) { rows.push(["detect", [parseInt(onset[2], 10), main[1]]]); rows.push(["onset", main]); continue; }
    rows.push([step.key, main]);
  }
  rows.push(["main", [n.start, n.end]]);
  if (n.kept) rows.push(["kept", [n.kept.start, n.kept.end]]);
  return rows.map(([key, pair], i) => {
    const before = i ? rows[i - 1][1] : null;
    return { key, pair, ds: pair && before ? pair[0] - before[0] : 0, de: pair && before ? pair[1] - before[1] : 0 };
  });
}

function why(n) {
  const rows = ladder(n), out = {};
  for (const r of rows) {
    if (Math.abs(r.ds) >= 180) out.start = r;
    if (Math.abs(r.de) >= 180) out.end = r;
  }
  return out;
}

function sleepStepNotes(report) {
  const n = report && report.nights && report.nights[report.nights.length - 1];
  if (!n) return {};
  const out = {};
  for (const r of ladder(n)) {
    const key = r.key === "kept" ? "settle" : r.key;
    if (!r.pair) { out[key] = "Last night: no night left after this step."; continue; }
    const moved = [r.ds ? "start " + minutesText(r.ds) : "", r.de ? "end " + minutesText(r.de) : ""].filter(Boolean).join(", ");
    out[key] = "Last night: " + span(r.pair) + (moved ? " (" + moved + ")" : " (no change)");
  }
  return out;
}

function nightPicker(report, redraw) {
  const nights = report.nights;
  engineNight = Math.min(engineNight, nights.length - 1);
  const n = nights[nights.length - 1 - engineNight];
  return [n, arrowButtons(engineNight < nights.length - 1 ? () => { engineNight++; redraw(); } : null,
    engineNight > 0 ? () => { engineNight--; redraw(); } : null, ["Earlier night", "Later night"])];
}

function sleepTrace(report) {
  const box = h("section", { class: "card" });
  const draw = () => {
    const [n, arrows] = nightPicker(report, draw);
    box.replaceChildren(h("header", null, h("h3", { text: "Night of " + dayLong(n.day) + ", traced" }), arrows), traceChart(n), traceWhy(n));
  };
  draw();
  return box;
}

const BAND_ASLEEP = new Set([1, 2]);
function traceChart(n) {
  const L = n.lanes, count = L.bpm.length, from = L.from, to = from + count * L.step;
  const X = (ts) => ((ts - from) / (to - from)) * 1000;
  const rows = [["Heart rate", 70], ["Motion", 46], ["Step ticks", 22], ["Strap's state", 12], ["Phone", 12], ["Stages", 48]];
  const ladderRows = ladder(n);
  const H = rows.reduce((t, r) => t + r[1] + 8, 0) + ladderRows.length * 18 + 8;
  const parts = [];
  let y = 0;
  const top = {};
  for (const [name, height] of rows) { top[name] = y; y += height + 8; }
  // heart rate
  const bpm = L.bpm.map((v, i) => [i, v]).filter((p) => p[1] > 0);
  if (bpm.length) {
    const lo = Math.min(...bpm.map((p) => p[1])) - 3, hi = Math.max(...bpm.map((p) => p[1])) + 3;
    let d = "", last = -9;
    for (const [i, v] of bpm) { d += (i - last > 2 ? "M" : "L") + ((i + 0.5) / count * 1000).toFixed(1) + " " + (top["Heart rate"] + 70 - ((v - lo) / (hi - lo)) * 70).toFixed(1); last = i; }
    parts.push(s("path", { d, fill: "none", stroke: "var(--heart)", "stroke-width": 1.6, "vector-effect": "non-scaling-stroke" }));
  }
  const bars = (values, row, height, tint, cap) => {
    const max = Math.max(cap || 0, ...values.filter((v) => v > 0)) || 1;
    values.forEach((v, i) => { if (v > 0) { const hgt = Math.max(1, Math.min(1, v / max) * height);
      parts.push(s("rect", { x: i / count * 1000, width: 1000 / count * 0.8, y: top[row] + height - hgt, height: hgt, fill: tint })); } });
  };
  bars(L.motionMg, "Motion", 46, "var(--dim)");
  bars(L.ticks, "Step ticks", 22, "var(--energy)");
  L.band.forEach((v, i) => { if (v >= 0) parts.push(s("rect", { x: i / count * 1000, width: 1000 / count, y: top["Strap's state"], height: 12, fill: BAND_ASLEEP.has(v) ? "var(--sleep)" : "var(--raised)" })); });
  for (const [a, b] of n.phoneSeen || []) parts.push(s("rect", { x: X(a), width: Math.max(1.5, X(b) - X(a)), y: top.Phone, height: 12, rx: 2, fill: "var(--energy)", opacity: 0.45 }));
  for (const [a, b] of n.phoneUnlocked || []) parts.push(s("rect", { x: X(a), width: Math.max(1.5, X(b) - X(a)), y: top.Phone + 3, height: 6, rx: 2, fill: "var(--energy)" }));
  const laneY = { awake: 0, wake: 0, rem: 1, light: 2, deep: 3 };
  for (const [stage, a, b] of n.stages || []) {
    const k = stage === "wake" ? "awake" : stage;
    parts.push(s("rect", { x: X(a), width: Math.max(1, X(b) - X(a)), y: top.Stages + (laneY[stage] ?? 0) * 12, height: 10, fill: `var(--${k})` }));
  }
  // the ladder: the night after each step
  let ly = y;
  for (const r of ladderRows) {
    if (r.pair) parts.push(s("rect", { x: X(r.pair[0]), width: Math.max(2, X(r.pair[1]) - X(r.pair[0])), y: ly + 3, height: 10, rx: 3,
      fill: r.key === "kept" ? "var(--good)" : r.ds || r.de ? "var(--accent)" : "var(--raised)" }));
    ly += 18;
  }
  for (const ts of [n.start, n.end]) parts.push(s("line", { x1: X(ts), x2: X(ts), y1: 0, y2: H, stroke: "var(--good)", "stroke-dasharray": "4 3", "vector-effect": "non-scaling-stroke" }));
  if (n.wrist) parts.push(s("rect", { x: X(n.wrist[0]), width: X(n.wrist[1]) - X(n.wrist[0]), y: top.Stages + 50, height: 3, fill: "var(--vitals)" }));
  for (const ts of n.alarmFired || []) parts.push(s("line", { x1: X(ts), x2: X(ts), y1: top.Phone - 4, y2: top.Phone + 16, stroke: "var(--bad)", "stroke-width": 2, "vector-effect": "non-scaling-stroke" }));
  const graphic = s("svg", { viewBox: `0 0 1000 ${H}`, preserveAspectRatio: "none", style: `height:${H}px`, role: "img",
    "aria-label": "The night traced: heart rate, motion, step ticks, the strap's state, phone use, stages, and the night after each step" }, parts);
  hover(graphic, count, (i) => {
    const at = from + i * L.step;
    return clock(at) + (L.bpm[i] > 0 ? " · " + whole(L.bpm[i]) + " bpm" : "") + (L.motionMg[i] >= 0 ? " · " + fixed(L.motionMg[i], 1) + " mg" : "") + (L.ticks[i] ? " · " + L.ticks[i] + " ticks" : "");
  });
  const names = rows.map(([name, height]) => h("span", { style: `height:${height + 8}px`, text: name }))
    .concat(ladderRows.map((r) => h("span", { class: "step", style: "height:18px", text: (CHAIN.find((c) => c[0] === r.key) || [0, r.key])[1] })));
  const hours = [];
  for (let t = Math.ceil(from / 7200) * 7200; t < to; t += 7200) hours.push(t);
  return h("div", { class: "chart trace" }, h("div", { class: "lanes" }, h("div", { class: "names trace-names" }, names), graphic),
    h("div", { class: "axis", style: "margin-left:160px" }, hours.map((t) => h("span", { text: clock(t) }))),
    h("p", { class: "note", text: "Green dashes: the night Kern kept from the chain. Blue line under the stages: the wrist-angle check (HDCZA). Red ticks: the strap alarm. Phone: pale = seen unlocked, solid = counted unlocked. Bars below: the night after each step, blue where that step moved an edge." }));
}

function traceWhy(n) {
  const w = why(n), name = (key) => (CHAIN.find((c) => c[0] === key) || [0, key])[1];
  const yes = (n.answers || []).filter((x) => n.kept && Math.abs(x.start - n.kept.start) <= 300);
  const cell = (title, ...kids) => h("div", null, h("b", { text: title }), kids);
  return h("div", { class: "why" },
    cell("Start · " + clock((n.kept || n).start), w.start ? "Last moved by " + name(w.start.key) + " (" + minutesText(w.start.ds) + ")." : "Where detection put it."),
    cell("End · " + clock((n.kept || n).end), w.end ? "Last moved by " + name(w.end.key) + " (" + minutesText(w.end.de) + ")." : "Where detection put it."),
    cell("Checks", n.wrist ? "Wrist angle (HDCZA): " + span(n.wrist) + ", start " + minutesText(n.start - n.wrist[0]) + ", end " + minutesText(n.end - n.wrist[1]) + " against Kern." : "Wrist angle: no clear still block.",
      n.told ? h("div", null, "You told: " + (n.told.start ? "asleep " + clock(n.told.start) : "") + (n.told.end ? " up " + clock(n.told.end) : "")) : null),
    cell("Kept on the phone", n.kept ? (n.kept.edited ? "Corrected by hand: " : "") + span([n.kept.start, n.kept.end])
      + (yes.length ? ". Morning question answered " + clock(yes[yes.length - 1].ts) + "." : n.answers && n.answers.length ? ". " + count(n.answers.length, "answer") + " recorded." : "") : "Not in the backup yet."));
}

function nightsTable(report, columns, rows) {
  return h("table", { class: "tbl" }, h("tr", null, columns.map((c) => h("th", { text: c }))), rows);
}

function wristCheck(report) {
  return card("Recent nights against the wrist angle", "flag: Kern ends 30+ min after the wrist moved, or starts 30+ min before it was still",
    nightsTable(report, ["Night", "Kern", "Wrist still", "Start", "End"], report.nights.slice().reverse().map((n) => {
      const k = n.kept || n, flag = n.wrist && (k.end - n.wrist[1] > 1800 || n.wrist[0] - k.start > 1800);
      return h("tr", { class: flag ? "flag" : null }, h("td", { text: dayShort(n.day) }), h("td", { text: span([k.start, k.end]) }), h("td", { text: span(n.wrist) }),
        h("td", { class: "n", text: n.wrist ? minutesText(k.start - n.wrist[0]) : "–" }), h("td", { class: "n", text: n.wrist ? minutesText(k.end - n.wrist[1]) : "–" }));
    })));
}

function stageMinutes(list) {
  const out = { deep: 0, light: 0, rem: 0, wake: 0 };
  for (const [stage, a, b] of list || []) { const k = stage === "awake" ? "wake" : stage; if (k in out) out[k] += (b - a) / 60; }
  return out;
}

function stageCompare(report) {
  const cols = ["deep", "light", "rem", "wake"];
  return card("Stages, Kern against the second stager", "minutes · the second stager starts recording once the new build has run",
    nightsTable(report, ["Night", "", "Deep", "Light", "REM", "Awake"], report.nights.slice().reverse().flatMap((n) => {
      const kern = n.kept && n.kept.stages && n.kept.stages.length ? stageMinutes(n.kept.stages) : stageMinutes(n.stages);
      const out = [h("tr", null, h("td", { text: dayShort(n.day) }), h("td", { text: "Kern" }), cols.map((c) => h("td", { class: "n", text: whole(kern[c]) })))];
      if (n.shadow && n.shadow.model) out.push(h("tr", { class: "sub" }, h("td"), h("td", { text: "second" }), cols.map((c) => h("td", { class: "n", text: whole(n.shadow.model[c]) }))));
      return out;
    })));
}

function answersCard(report) {
  const rows = report.nights.slice().reverse().filter((n) => n.answers && n.answers.length);
  return card("Answers recorded", count(rows.length, "night"), rows.length ? nightsTable(report, ["Night", "Answered", "Start", "End"], rows.flatMap((n) =>
    n.answers.map((x) => h("tr", null, h("td", { text: dayShort(n.day) }), h("td", { text: clock(x.ts) }), h("td", { text: x.start ? clock(x.start) : "–" }), h("td", { text: x.end ? clock(x.end) : "–" })))))
    : h("div", { class: "empty", text: "No answers in this backup." }));
}

function stepSplit(report) {
  const days = report.stepDays.slice().reverse();
  return card("Each day's ticks, split by the rules in force", report.minBoutTicks + "-tick walking bouts · " + report.ticksPerStep + " ticks a step",
    nightsTable(report, ["Day", "Raw ticks", "Walking class", "In bouts", "Dropped", "Steps now", "Stored"], days.map((d) =>
      h("tr", null, h("td", { text: dayShort(d.day) }), ["rawTicks", "gatedTicks", "boutTicks", "droppedTicks", "steps", "stored"].map((k) => h("td", { class: "n", text: whole(d[k]) }))))),
    h("p", { class: "note", text: "Raw: every counter tick. Walking class: ticks the strap marked as walking or running, within plausible rates. In bouts: those in a streak of " + report.minBoutTicks + " or more. Stored: what the phone had saved when this backup was made (an older rule if the recount had not run yet)." }));
}

function batteryCard(report) {
  const hourly = report.battery.hourly || [];
  const drain = Object.entries(report.battery.drainByDay || {});
  if (!hourly.length) return card("Battery", "", h("div", { class: "empty", text: "No battery readings in this backup." }));
  const from = hourly[0][0], to = hourly[hourly.length - 1][0];
  const labels = [dayShort(dayKey(new Date(from * 1000))), dayShort(dayKey(new Date(to * 1000)))];
  return card("Battery, 14 days", "last reading " + fixed(hourly[hourly.length - 1][1], 0) + " %",
    line(hourly.map((p) => [p[0], p[1]]), { from, to, tint: "var(--good)", gap: 3 * 3600, formatX: (t) => dayNear(dayKey(new Date(t * 1000))) + " " + clock(t), formatY: (v) => fixed(v, 0) + " %", height: 140, labels }),
    drain.length ? dayBars(drain, { days: Math.min(14, drain.length + 1), tint: "var(--energy)", format: (v) => fixed(v, 1) + " %", height: 70, end: drain[drain.length - 1][0] }) : null,
    h("p", { class: "note", text: "Lower bars: each day's drop while not charging." }));
}

function fitCard(report) {
  const r = report.learned.report || {};
  const rows = Object.entries(r).filter(([, v]) => typeof v !== "object").map(([k, v]) => row(k.replace(/([A-Z])/g, " $1").toLowerCase(), typeof v === "number" ? fixed(v, Number.isInteger(v) ? 0 : 2) : String(v)));
  return card("The last fit", report.learned.at ? ago(report.learned.at) : "never", rows,
    h("h4", { class: "group", text: "Runs" }), h("pre", { class: "log", text: (report.fitLog || []).join("\n") }));
}

function goldenCard(report) {
  return card("The nights you told Kern about", "the replay's night against what you said · within 15 min passes",
    nightsTable(report, ["Night", "You said", "Replay", "Start", "End"], report.golden.slice().reverse().map((g) => {
      const bad = (x) => x != null && Math.abs(x) > 15;
      return h("tr", { class: bad(g.startMiss) || bad(g.endMiss) ? "flag" : null }, h("td", { text: dayShort(g.day), title: g.note }),
        h("td", { text: (g.toldStart ? clock(g.toldStart) : "?") + " – " + (g.toldEnd ? clock(g.toldEnd) : "?") }), h("td", { text: span(g.replay) }),
        h("td", { class: "n", text: g.startMiss != null ? g.startMiss + " min" : "–" }), h("td", { class: "n", text: g.endMiss != null ? g.endMiss + " min" : "–" }));
    })));
}
