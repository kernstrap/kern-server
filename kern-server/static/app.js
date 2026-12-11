// Kern dashboard: a read-only mirror of what the app shows, from the server's copy.
"use strict";

// ---------- small helpers ----------

const NS = "http://www.w3.org/2000/svg";

function build(node, attrs, kids) {
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "style") node.style.cssText = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return node;
}
const h = (tag, attrs, ...kids) => build(document.createElement(tag), attrs, kids);
const s = (tag, attrs, ...kids) => build(document.createElementNS(NS, tag), attrs, kids);

// ---------- the sealed records (LOCAL PATCH 161) ----------
// The server keeps only sealed boxes (KernSyncCrypt.swift on the phone). The key comes from a passphrase, typed
// once per browser: PBKDF2-SHA256, salt "kern-dashboard-v1", 600 000 rounds, AES-256-GCM. It is kept in this
// browser's IndexedDB as a key that cannot be read back out, only used. `api()` answers the queries the server
// used to answer, from the opened records.

const KDF_SALT = "kern-dashboard-v1", KDF_ROUNDS = 600000;
let dashKey = null;

function keyStore(mode, work) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("kern", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("keys");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("keys", mode), request = work(tx.objectStore("keys"));
      tx.oncomplete = () => { open.result.close(); resolve(request && request.result); };
      tx.onerror = () => { open.result.close(); reject(tx.error); };
    };
  });
}
async function storedKey() {
  if (dashKey) return dashKey;
  try { dashKey = (await keyStore("readonly", (store) => store.get("dash"))) || null; } catch (error) { dashKey = null; }
  return dashKey;
}
async function forgetKey() {
  dashKey = null;
  try { await keyStore("readwrite", (store) => store.delete("dash")); } catch (error) { /* nothing kept */ }
}
async function deriveKey(passphrase) {
  const text = new TextEncoder();
  const base = await crypto.subtle.importKey("raw", text.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt: text.encode(KDF_SALT), iterations: KDF_ROUNDS, hash: "SHA-256" },
    base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
}
async function openBox(key, box, place) {
  const bytes = Uint8Array.from(atob(box), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(place) },
    key, bytes.slice(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

async function fetchJSON(path) {
  const response = await fetch("/api/v1/" + path, { credentials: "same-origin", headers: { Accept: "application/json" } });
  const type = response.headers.get("content-type") || "";
  if (!response.ok || !type.includes("json")) {
    throw new Error(response.status === 401 || !type.includes("json") ? "signed-out" : "The server answered " + response.status);
  }
  return response.json();
}

// The opened vault, fetched again when a view asks for fresh figures and the copy is over half a minute old.
let vault = null, vaultAt = 0, vaultLoading = null;
async function openVault(key, raw) {
  const open = (box, place) => openBox(key, box, place);
  const [points, days, nights, workouts] = await Promise.all([
    Promise.all(raw.points.map(async ([day, box]) => [day, await open(box, "points|" + day)])),
    Promise.all(raw.days.map(async ([day, box, updated]) => [day, { body: await open(box, "day|" + day), updated }])),
    Promise.all(raw.nights.map(([id, , box]) => open(box, "night|" + id))),
    Promise.all(raw.workouts.map(([id, , box]) => open(box, "workout|" + id))),
  ]);
  return { status: raw.status, metrics: raw.metrics, points: new Map(points), days: new Map(days), nights, workouts };
}
async function loadVault(fresh) {
  if (vault && !(fresh && Date.now() - vaultAt > 30000)) return vault;
  if (!vaultLoading) {
    vaultLoading = (async () => {
      const key = await storedKey();
      if (!key) throw new Error("locked");
      const raw = await fetchJSON("vault");
      try {
        vault = await openVault(key, raw);
      } catch (error) {
        // A box the key does not open: the passphrase changed (or a record was tampered with).
        await forgetKey();
        throw new Error("locked");
      }
      vaultAt = Date.now();
      return vault;
    })().finally(() => { vaultLoading = null; });
  }
  return vaultLoading;
}

// As the first server did: a night still marked open three hours after its end is treated as finished.
const OPEN_LIMIT_SECONDS = 3 * 3600;
const nightBody = (n) => (n.open && Date.now() / 1000 - (n.endTs || 0) >= OPEN_LIMIT_SECONDS ? { ...n, open: false } : n);

async function api(path, fresh) {
  const v = await loadVault(fresh);
  const [name, search] = path.split("?");
  const q = new URLSearchParams(search || "");
  const limit = (fallback, most) => Math.min(most, parseInt(q.get("limit") || fallback, 10));
  const valuesOf = (id) => [...v.points].filter(([, values]) => values[id] != null).map(([day, values]) => [day, values[id]]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const nightFor = (day) => v.nights.filter((n) => n.wakeDay === day).sort((a, b) => (b.endTs - b.startTs) - (a.endTs - a.startTs))[0];
  switch (name) {
    case "status": return v.status;
    case "metrics": return { metrics: v.metrics.map((m) => { const values = valuesOf(m.id), last = values[values.length - 1];
      return { ...m, count: values.length, latest: last ? { day: last[0], value: last[1] } : null }; }) };
    case "series": {
      const since = dayKey(new Date(Date.now() - Math.min(4000, parseInt(q.get("days") || "30", 10)) * 86400000));
      return { id: q.get("id"), points: valuesOf(q.get("id")).filter((p) => p[0] >= since) };
    }
    case "days": return { days: [...v.days.keys()].sort().reverse().slice(0, limit("60", 400)).map((day) => {
      const b = v.days.get(day).body, out = {};
      for (const k of ["day", "active", "resting", "total", "charge", "effort", "rest", "restingHr", "hrv", "steps", "energySource"]) out[k] = b[k] ?? null;
      return out; }) };
    case "today": case "day": {
      const keys = [...v.days.keys()].sort(), day = name === "day" && q.get("day") ? q.get("day") : keys[keys.length - 1];
      const row = day && v.days.get(day);
      if (!row) return { day: null };
      const night = nightFor(day);
      return { day: row.body, updated: row.updated, night: night ? nightBody(night) : null,
        workouts: v.workouts.filter((w) => w.day === day).sort((a, b) => a.startTs - b.startTs) };
    }
    case "workouts": return { workouts: [...v.workouts].sort((a, b) => b.startTs - a.startTs).slice(0, limit("100", 4000)) };
    case "nights": return { nights: [...v.nights].sort((a, b) => b.endTs - a.endTs).slice(0, limit("30", 400)).map(nightBody) };
  }
  throw new Error("Unknown query " + name);
}

// The passphrase, once per browser. Checked against a real box before it is kept.
function unlockView() {
  const input = h("input", { type: "password", autocomplete: "current-password", placeholder: "Passphrase", "aria-label": "Passphrase", class: "unlock-input" });
  const note = h("p", { class: "note", role: "alert" });
  const button = h("button", { class: "back", type: "submit", text: "Unlock" });
  const form = h("form", { class: "unlock", onsubmit: async (event) => {
    event.preventDefault();
    if (!input.value) return;
    button.disabled = true; note.textContent = "Opening…";
    try {
      const key = await deriveKey(input.value);
      const raw = await fetchJSON("vault");
      const sample = raw.days[0] || raw.points[0];
      if (sample) await openBox(key, sample[1], (raw.days[0] ? "day|" : "points|") + sample[0]);
      vault = await openVault(key, raw); vaultAt = Date.now(); dashKey = key;
      try { await keyStore("readwrite", (store) => store.put(key, "dash")); } catch (error) { /* this visit only */ }
      input.value = ""; shown = ""; render();
    } catch (error) {
      note.textContent = error.message === "signed-out" ? "The sign in for this page has expired. Reload." : "That passphrase does not open the records.";
      button.disabled = false; input.select();
    }
  } }, input, button, note);
  return h("div", { class: "page" }, headline("Locked", "Your figures are encrypted on the phone. Enter the passphrase to open them in this browser."), form);
}

// A series over the `days` days that end on the day being shown, which is today unless an earlier day is chosen.
const endKey = () => state.day || dayKey(new Date());
const daysBack = () => Math.max(0, Math.round((dayDate(dayKey(new Date())) - dayDate(endKey())) / 86400000));
const series = async (id, days) => (await api("series?id=" + encodeURIComponent(id) + "&days=" + (days + daysBack()))).points
  .filter((point) => point[0] <= endKey());

const whole = (v) => (v == null ? "–" : Math.round(v).toLocaleString());
const fixed = (v, d) => (v == null ? "–" : v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
function duration(minutes) {
  if (minutes == null) return "–";
  const total = Math.round(minutes);
  return total < 60 ? total + " m" : Math.floor(total / 60) + " h " + (total % 60) + " m";
}
const clock = (ts) => new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const dayDate = (key) => new Date(key + "T12:00:00");
const dayKey = (date) => date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0");
const dayShort = (key) => dayDate(key).toLocaleDateString(undefined, { day: "numeric", month: "short" });
const dayLong = (key) => dayDate(key).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
function dayNear(key) {
  const today = dayKey(new Date());
  if (key === today) return "Today";
  if (key === dayKey(new Date(Date.now() - 86400000))) return "Yesterday";
  return dayDate(key).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}
function ago(ts) {
  const seconds = Math.max(0, Date.now() / 1000 - ts);
  if (seconds < 90) return "just now";
  if (seconds < 3600) return Math.round(seconds / 60) + " min ago";
  if (seconds < 86400) return Math.round(seconds / 3600) + " h ago";
  return Math.round(seconds / 86400) + " d ago";
}
function bytes(n) {
  return n > 1048576 ? fixed(n / 1048576, 1) + " MB" : whole(n / 1024) + " kB";
}
const count = (n, word) => whole(n) + " " + word + (n === 1 ? "" : "s");
const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

function metricText(metric, value) {
  if (value == null) return "–";
  if (metric.unit === "min") return duration(value);
  if (metric.unit === "%" && Math.abs(value) <= 1.5) return whole(value * 100);
  return fixed(value, Math.min(2, metric.decimals || 0));
}
const metricUnit = (metric) => (metric.unit === "min" ? "" : metric.unit || "");

const COLORS = { Energy: "energy", Sleep: "sleep", Rest: "sleep", Heart: "heart", Charge: "good", Effort: "energy", Strain: "energy",
  Activity: "vitals", Health: "vitals", Nutrition: "good" };
const color = (category) => "var(--" + (COLORS[category] || "accent") + ")";

// ---------- tooltip ----------

const tip = document.getElementById("tip");
function showTip(x, y, text) {
  tip.textContent = text;
  tip.hidden = false;
  tip.style.left = Math.min(window.innerWidth - 70, Math.max(70, x)) + "px";
  tip.style.top = Math.max(34, y) + "px";
}
const hideTip = () => { tip.hidden = true; };

// Pointer position over a chart as an index, and a label for it.
function hover(target, count, label, mark) {
  const move = (event) => {
    const box = target.getBoundingClientRect();
    const index = Math.min(count - 1, Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * count)));
    const text = label(index);
    if (text) showTip(box.left + ((index + 0.5) / count) * box.width, box.top, text); else hideTip();
    if (mark) mark(index);
  };
  target.addEventListener("pointermove", move);
  target.addEventListener("pointerdown", move);
  target.addEventListener("pointerleave", () => { hideTip(); if (mark) mark(-1); });
}

// ---------- charts ----------

// One bar per calendar day from `from` to `to`, so a day with no reading is a gap, not a squeeze.
function dayBars(points, { days, tint, format, height = 120, soft, end: endDay }) {
  const end = dayDate(endDay || endKey());
  const keys = [];
  for (let i = days - 1; i >= 0; i--) keys.push(dayKey(new Date(end.getTime() - i * 86400000)));
  const byDay = new Map(points);
  const values = keys.map((key) => (byDay.has(key) ? byDay.get(key) : null));
  const present = values.filter((v) => v != null);
  if (!present.length) return h("div", { class: "empty", text: "No readings in this range" });
  const top = Math.max(...present) || 1;
  const width = days > 120 ? 1 : 0.72;
  const bars = values.map((value, i) => value == null ? null : s("rect", {
    class: "bar" + (soft && soft(keys[i]) ? " soft" : ""), x: i + (1 - width) / 2, width,
    y: 100 - Math.max(1.5, (value / top) * 100), height: Math.max(1.5, (value / top) * 100), rx: days > 60 ? 0 : 0.18 }));
  const graphic = s("svg", { viewBox: `0 0 ${days} 100`, preserveAspectRatio: "none", role: "img",
    "aria-label": `${present.length} days, highest ${format(top)}` },
    s("line", { class: "grid", x1: 0, x2: days, y1: 100, y2: 100 }), bars);
  const box = h("div", { class: "chart", style: `--c:${tint};--h:${height}px` }, graphic,
    h("div", { class: "axis" }, h("span", { text: dayShort(keys[0]) }), h("span", { text: "max " + format(top) }),
      h("span", { text: dayShort(keys[keys.length - 1]) })));
  hover(graphic, days, (i) => dayNear(keys[i]) + " · " + (values[i] == null ? "no reading" : format(values[i])),
    (i) => bars.forEach((bar, j) => bar && bar.classList.toggle("hot", i === j)));
  return box;
}

// A line over time. `points` are [x, y]; a gap longer than `gap` breaks the line.
function line(points, { from, to, tint, gap, formatX, formatY, height = 120, labels }) {
  if (points.length < 2) return h("div", { class: "empty", text: "Not enough readings yet" });
  const ys = points.map((p) => p[1]);
  const low = Math.floor(Math.min(...ys) / 5) * 5 - 5, high = Math.ceil(Math.max(...ys) / 5) * 5 + 5;
  const px = (x) => ((x - from) / (to - from)) * 1000, py = (y) => 100 - ((y - low) / (high - low)) * 100;
  let path = "", last = null;
  for (const [x, y] of points) {
    path += (last == null || x - last > gap ? "M" : "L") + px(x).toFixed(1) + " " + py(y).toFixed(1);
    last = x;
  }
  const cursor = s("line", { class: "cursor", y1: 0, y2: 100, x1: 0, x2: 0, visibility: "hidden" });
  const graphic = s("svg", { viewBox: "0 0 1000 100", preserveAspectRatio: "none", role: "img",
    "aria-label": `From ${formatY(Math.min(...ys))} to ${formatY(Math.max(...ys))}` },
    [0, 50, 100].map((y) => s("line", { class: "grid", x1: 0, x2: 1000, y1: y, y2: y })),
    s("path", { class: "line", d: path }), cursor);
  const box = h("div", { class: "chart", style: `--c:${tint};--h:${height}px` }, graphic,
    h("div", { class: "scale" }, h("span", { text: high }), h("span", { text: low })),
    h("div", { class: "axis" }, labels.map((text) => h("span", { text }))));
  const slots = 200;
  hover(graphic, slots, (i) => {
    const x = from + ((i + 0.5) / slots) * (to - from);
    let best = null;
    for (const point of points) if (best == null || Math.abs(point[0] - x) < Math.abs(best[0] - x)) best = point;
    if (!best || Math.abs(best[0] - x) > gap) return "";
    cursor.setAttribute("x1", px(best[0])); cursor.setAttribute("x2", px(best[0]));
    return formatX(best[0]) + " · " + formatY(best[1]);
  }, (i) => cursor.setAttribute("visibility", i < 0 ? "hidden" : "visible"));
  return box;
}

function hourBars(hourly, tint, unit = "kcal", label = "Active kilocalories by hour") {
  const top = Math.max(...hourly, 1);
  const bars = hourly.map((value, i) => s("rect", { class: "bar", x: i + 0.14, width: 0.72, rx: 0.18,
    y: 100 - Math.max(value > 0 ? 2 : 0.6, (value / top) * 100), height: Math.max(value > 0 ? 2 : 0.6, (value / top) * 100),
    style: value > 0 ? null : "fill:var(--raised)" }));
  const graphic = s("svg", { viewBox: "0 0 24 100", preserveAspectRatio: "none", role: "img", "aria-label": label }, bars);
  hover(graphic, 24, (i) => String(i).padStart(2, "0") + ":00 · " + whole(hourly[i]) + (unit ? " " + unit : ""),
    (i) => bars.forEach((bar, j) => bar.classList.toggle("hot", i === j)));
  return h("div", { class: "chart", style: `--c:${tint};--h:120px` }, graphic,
    h("div", { class: "axis" }, ["00", "06", "12", "18", "24"].map((text) => h("span", { text }))));
}

const STAGES = [["awake", "Awake"], ["rem", "REM"], ["light", "Light"], ["deep", "Deep"]];

// The night as Apple's Health draws it: a rounded block for each stretch of a stage, and a line
// carrying the eye from where one stage ends to where the next begins, shaded from one colour to the other.
// Drawn in real pixels and redrawn when the card changes width, so corners and lines keep their shape.
const LANE = 34, BLOCK = 22, JOIN = 2;
let gradientSeq = 0;

function stageLanes(night) {
  // The chart runs from falling asleep to the last moment asleep; lying awake before and after is time in bed.
  let intervals = (night.intervals || []).map(([stage, start, end]) => ({ stage, start, end, lane: STAGES.findIndex((item) => item[0] === stage) }))
    .filter((item) => item.lane >= 0 && item.end > item.start).sort((a, b) => a.start - b.start);
  const firstAsleep = intervals.findIndex((item) => item.stage !== "awake");
  let lastAsleep = -1;
  intervals.forEach((item, i) => { if (item.stage !== "awake") lastAsleep = i; });
  if (firstAsleep >= 0) intervals = intervals.slice(firstAsleep, lastAsleep + 1);
  const from = intervals.length ? intervals[0].start : 0;
  const to = intervals.length ? intervals[intervals.length - 1].end : night.endTs - night.startTs;
  intervals = intervals.map((item) => Object.assign({}, item, { start: item.start - from, end: item.end - from }));
  const span = Math.max(60, to - from);
  const height = LANE * STAGES.length;
  const graphic = s("svg", { role: "img", "aria-label": "Sleep stages through the night", style: `height:${height}px` });
  const centre = (lane) => lane * LANE + LANE / 2;

  function draw(width) {
    if (!(width > 0)) return;
    const px = (seconds) => (seconds / span) * width;
    const defs = s("defs"), links = [], blocks = [];
    for (let i = 0; i < intervals.length; i++) {
      const item = intervals[i], next = intervals[i + 1];
      // A block is as wide as its time. A stage of a few seconds is one line, the width of the joins
      // either side of it, so it reads as a spike and never spills over its neighbours.
      const true_w = px(item.end) - px(item.start), w = Math.max(JOIN, true_w);
      const x = px(item.start) - (w - true_w) / 2;
      blocks.push(s("rect", { x, y: centre(item.lane) - BLOCK / 2, width: w, height: BLOCK, rx: Math.min(6, w / 2), style: `fill:var(--${item.stage})` }));
      // Joined only when the next stage follows on; a gap in the record stays a gap.
      if (!next || next.lane === item.lane || next.start - item.end > 90) continue;
      // The join sits just inside the wider of the two blocks it joins, so it always touches both.
      const at = px((item.end + next.start) / 2), down = next.lane > item.lane;
      const upper = down ? item : next, lower = down ? next : item;
      const id = "stagelink" + (++gradientSeq);
      defs.append(s("linearGradient", { id, gradientUnits: "userSpaceOnUse", x1: 0, x2: 0, y1: centre(upper.lane), y2: centre(lower.lane) },
        s("stop", { offset: 0, style: `stop-color:var(--${upper.stage})` }), s("stop", { offset: 1, style: `stop-color:var(--${lower.stage})` })));
      const from = centre(upper.lane), to = centre(lower.lane);
      links.push(s("line", { x1: at, x2: at, y1: from, y2: to, stroke: `url(#${id})`, "stroke-width": JOIN, "stroke-linecap": "butt" }));
    }
    graphic.setAttribute("viewBox", `0 0 ${width} ${height}`);
    graphic.replaceChildren(defs,
      ...[1, 2, 3].map((n) => s("line", { class: "grid", x1: 0, x2: width, y1: n * LANE, y2: n * LANE })), ...links, ...blocks);
  }
  new ResizeObserver((entries) => draw(entries[0].contentRect.width)).observe(graphic);

  hover(graphic, 240, (i) => {
    const at = ((i + 0.5) / 240) * span;
    const found = intervals.find((item) => at >= item.start && at < item.end);
    return clock(night.startTs + from + at) + (found ? " · " + STAGES[found.lane][1] : "");
  });
  return h("div", { class: "chart" }, h("div", { class: "lanes" },
    h("div", { class: "names", style: `grid-auto-rows:${LANE}px` }, STAGES.map(([, name]) => h("span", { text: name }))), graphic),
    h("div", { class: "axis", style: "margin-left:52px" }, h("span", { text: clock(night.startTs + from) }), h("span", { text: clock(night.startTs + to) })));
}

// ---------- rings (the Strain head draws its own) ----------

const R = 88, C = 2 * Math.PI * R;
function arc(tint, start, length, extra) {
  return s("circle", Object.assign({ cx: 102, cy: 102, r: R, fill: "none", stroke: tint, "stroke-width": 22,
    "stroke-dasharray": `${Math.max(0, length)} ${C}`, "stroke-dashoffset": -start, transform: "rotate(-90 102 102)" }, extra));
}
// ---------- blocks ----------

const card = (title, note, ...kids) => h("section", { class: "card" },
  title ? h("header", null, h("h3", { text: title }), note ? h("span", { text: note }) : null) : null, kids);
const wide = (node) => { node.classList.add("wide"); return node; };
const row = (label, value, detail, dot) => h("div", { class: "row" },
  h("div", { class: "k" }, dot ? h("i", { class: "dot", style: `--c:${dot}` }) : null,
    h("div", null, label, detail ? h("small", { text: detail }) : null)),
  h("div", { class: "v" }, value));
const tile = (label, value, unit) => h("div", { class: "tile" }, h("small", { text: label }),
  h("b", null, value, unit && value !== "–" ? h("span", { text: unit }) : null));
const headline = (title, lede) => h("div", { class: "headline" }, h("h2", { text: title }), h("p", { text: lede }));
function skeleton() {
  return h("div", { class: "page", "aria-label": "Loading" }, h("div", { class: "sk ring" }), h("div", { class: "sk bar" }),
    h("div", { class: "sk bar", style: "width:min(480px,86%);height:18px;margin-bottom:24px" }),
    h("div", { class: "cards" }, h("div", { class: "sk block" }), h("div", { class: "sk block" }), h("div", { class: "sk block" })));
}
function arrowButtons(older, newer, labels) {
  const icon = (d) => s("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" }, s("path", { d, fill: "none", stroke: "currentColor", "stroke-width": 2.6, "stroke-linecap": "round", "stroke-linejoin": "round" }));
  return h("div", { class: "arrows" },
    h("button", { "aria-label": labels[0], disabled: !older, onclick: older || null }, icon("M15 5l-7 7 7 7")),
    h("button", { "aria-label": labels[1], disabled: !newer, onclick: newer || null }, icon("M9 5l7 7-7 7")));
}
// ---------- views (the app's page set: Sleep · Strain · Health · Progress · More) ----------

const state = { day: null, night: 0, range: 30, metricRange: 30 };

// The part each page shows, remembered per browser (the app remembers its own selection the same way).
let partState = {};
try { partState = JSON.parse(localStorage.getItem("kern.parts") || "{}"); } catch (error) { partState = {}; }
const saveParts = () => { try { localStorage.setItem("kern.parts", JSON.stringify(partState)); } catch (error) { /* private window */ } };
const pickPart = (name, parts, argument) =>
  parts.some((part) => part.id === argument) ? argument : (parts.some((part) => part.id === partState[name]) ? partState[name] : parts[0].id);

const PAGES = {
  sleep: { title: "Sleep", tint: "var(--sleep)" },
  strain: { title: "Strain", tint: "var(--energy)" },
  health: { title: "Health", tint: "var(--heart)" },
  progress: { title: "Progress", tint: "var(--accent)" },
};

function noData() {
  return h("div", { class: "page" }, headline("Nothing Synced Yet", "Open Kern on the phone. It sends its data here after it refreshes."));
}

async function loadDay() {
  const data = await api(state.day ? "day?day=" + state.day : "today", true);
  return data.day ? data : null;
}

async function dayNav() {
  const days = (await api("days?limit=400")).days.map((d) => d.day);   // newest first
  const at = state.day ? days.indexOf(state.day) : 0;
  return arrowButtons(at < days.length - 1 ? () => { state.day = days[at + 1]; render(); } : null,
    at > 0 ? () => { state.day = at === 1 ? null : days[at - 1]; render(); } : null, ["Earlier day", "Later day"]);
}

// ---------- the section bar (patches 259–261): the page's parts as chips, and search ----------

const ICONS = {
  search: "M10.5 3a7.5 7.5 0 1 1 0 15 7.5 7.5 0 0 1 0-15zm9.6 17.5-4.8-4.8",
  bolt: "M13.5 2 5 13.5h5.5L9.5 22 19 10h-6z",
};
const iconSvg = (name, size) => s("svg", { viewBox: "0 0 24 24", width: size, height: size, "aria-hidden": "true" },
  s("path", { d: ICONS[name], fill: name === "bolt" ? "currentColor" : "none", stroke: name === "bolt" ? "none" : "currentColor",
    "stroke-width": 2.2, "stroke-linecap": "round" }));

// One part at a time (option B, section-bar-v2): the chips switch parts, each part opens with its head of key
// figures. The search circle opens a field over every page's parts and every metric on record.
function sectionBar(name, parts, current) {
  const go = (part) => { partState[name] = part; saveParts(); location.hash = "#/" + name + "/" + part; };
  const chips = parts.map((part) => h("button", { class: "chip" + (part.id === current ? " on" : ""), role: "tab",
    "aria-selected": part.id === current, text: part.title, onclick: () => go(part.id) }));
  const input = h("input", { type: "search", placeholder: "Search parts and metrics", "aria-label": "Search" });
  const results = h("div", null);
  const find = h("div", { class: "sfind", hidden: true }, input, results);
  const search = h("button", { class: "search", "aria-label": "Search", onclick: () => {
    find.hidden = !find.hidden;
    if (!find.hidden) { input.focus(); runSearch(); } else { input.value = ""; results.replaceChildren(); }
  } }, iconSvg("search"));

  async function runSearch() {
    const words = input.value.trim().toLowerCase();
    results.replaceChildren();
    if (!words) return;
    const hits = [];
    for (const [page, list] of Object.entries(PARTS_OF)) {
      for (const part of list) {
        const hay = (page + " " + part.title + " " + (part.hint || "")).toLowerCase();
        if (hay.includes(words)) hits.push({ label: part.title, where: PAGES[page].title, href: "#/" + page + "/" + part.id });
      }
    }
    try {
      for (const metric of (await api("metrics")).metrics) {
        if (metric.source === "trend") continue;
        if ((metric.title + " " + metric.category).toLowerCase().includes(words))
          hits.push({ label: metric.title, where: metric.category, href: "#/metric/" + encodeURIComponent(metric.id) });
      }
    } catch (error) { /* locked or loading: the parts above are still there */ }
    if (!hits.length) { results.append(h("div", { class: "none", text: "Nothing matches “" + input.value.trim() + "”" })); return; }
    for (const hit of hits.slice(0, 12)) {
      results.append(h("button", { class: "hit", onclick: () => { location.hash = hit.href; } },
        h("b", { text: hit.label }), h("small", { text: hit.where })));
    }
  }
  input.addEventListener("input", runSearch);

  return h("div", null,
    h("div", { class: "sbar", role: "navigation", "aria-label": PAGES[name].title + " sections" },
      h("div", { class: "chips", role: "tablist" }, chips), search), find);
}

// ---------- streaks (KernStreaks.swift / StreakCalculator.swift, mirrored) ----------

// Clock times wrap at midnight, so averages and differences go around the circle.
function circularMean(minutes) {
  let x = 0, y = 0;
  for (const value of minutes) { const angle = (value / 1440) * 2 * Math.PI; x += Math.cos(angle); y += Math.sin(angle); }
  if (!x && !y) return null;
  let angle = Math.atan2(y, x);
  if (angle < 0) angle += 2 * Math.PI;
  return (angle / (2 * Math.PI)) * 1440;
}
function circularDifference(a, b) {
  let diff = ((a - b) % 1440 + 1440) % 1440;
  return diff > 720 ? diff - 1440 : diff;
}

// StreakCalculator.streaks: the run ending today, or at yesterday when today has not qualified yet.
function streakRuns(dayKeys, qualified, today) {
  const days = new Set();
  for (let i = 0; i < Math.min(dayKeys.length, qualified.length); i++) {
    if (qualified[i]) days.add(Math.round(dayDate(dayKeys[i]).getTime() / 86400000));
  }
  if (!days.size) return { current: 0, longest: 0 };
  let longest = 0;
  for (const d of days) {
    if (days.has(d - 1)) continue;
    let len = 1;
    while (days.has(d + len)) len++;
    longest = Math.max(longest, len);
  }
  let current = 0;
  const t = Math.round(dayDate(today).getTime() / 86400000);
  const anchor = days.has(t) ? t : days.has(t - 1) ? t - 1 : null;
  if (anchor != null) { current = 1; while (days.has(anchor - current)) current++; }
  return { current, longest };
}

// KernStreakMath.daily: a daily streak; today counts only once it is kept, and the last 14 days become dots.
function dailyStreak(days, today) {
  const byDay = new Map(days.map((entry) => [entry.day, entry.kept]));
  const rows = [...byDay].filter(([day, kept]) => day !== today || kept).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const runs = streakRuns(rows.map((row) => row[0]), rows.map((row) => row[1]), today);
  const base = dayDate(today), recent = [];
  for (let back = 13; back >= 0; back--) {
    const date = new Date(base); date.setDate(date.getDate() - back);
    const key = dayKey(date);
    recent.push(byDay.has(key) ? byDay.get(key) : null);
  }
  return { current: runs.current, longest: Math.max(runs.longest, runs.current), recent };
}

// KernStreakMath.weekly: weeks in a row with 3+ workouts; the week under way counts once it has enough.
// The app counts weeks on the device calendar; here a week starts Monday.
function weeklyStreak(workoutStarts) {
  const mondayOf = (date) => { const d = new Date(date); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d; };
  const thisWeek = mondayOf(new Date());
  const count = (back) => {
    const start = new Date(thisWeek); start.setDate(start.getDate() - back * 7);
    const end = new Date(thisWeek); end.setDate(end.getDate() - (back - 1) * 7);
    return workoutStarts.filter((ts) => ts * 1000 >= start.getTime() && ts * 1000 < end.getTime()).length;
  };
  const kept = [];
  for (let back = 0; back < 26; back++) kept.push(count(back) >= 3);
  let current = kept[0] ? 1 : 0;
  for (let back = 1; back < 26 && kept[back]; back++) current++;
  let longest = 0, run = 0;
  for (const value of [...kept].reverse()) { run = value ? run + 1 : 0; longest = Math.max(longest, run); }
  const left = 3 - count(0);
  return { current, longest: Math.max(longest, current), recent: kept.slice(0, 8).reverse(),
    toKeep: !kept[0] && current > 0 ? left + (left === 1 ? " more workout this week to keep it" : " more workouts this week to keep it") : null };
}

// KernStreakMath.bedtimes: nights asleep within 30 minutes of the usual bedtime, the usual the circular mean
// of the (up to 13) nights before each. The onset is the first stretch not awake; the clock is the night's own.
const BEDTIME_WINDOW = 30;
function onsetMinutes(night) {
  const first = (night.intervals || []).find(([stage]) => stage !== "awake");
  if (!first) return null;
  return ((((first[1] + (night.tz || 0)) % 86400) + 86400) % 86400) / 60;
}
// Minutes after local midnight, as a clock. The onset and the score's average are already the night's own
// local minutes, so no timezone is added here, adding it would shift the clock by the offset.
const minClock = (minutes) => {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
};
function bedtimeNights(nights) {
  const sorted = nights.filter((night) => onsetMinutes(night) != null).sort((a, b) => a.startTs - b.startTs);
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    const prior = sorted.slice(Math.max(0, i - 13), i).map(onsetMinutes);
    if (prior.length < 3) continue;
    const usual = circularMean(prior);
    if (usual == null) continue;
    out.push({ night: sorted[i], onset: onsetMinutes(sorted[i]), usual, kept: Math.abs(circularDifference(onsetMinutes(sorted[i]), usual)) <= BEDTIME_WINDOW });
  }
  return out;
}

// The three built-in streaks the vault can carry. The move-goal streak needs the goal, which lives on the
// phone and is not in the sync payload, so it stays there.
const STREAK_INFO = {
  sleep: { title: "Sleep 85+", unit: (n) => (n === 1 ? "night" : "nights"), tint: "var(--sleep)",
    sentence: (n) => n + " nights in a row of 85+ sleep" },
  workouts: { title: "3 workouts a week", unit: (n) => (n === 1 ? "week" : "weeks"), tint: "var(--energy)",
    sentence: (n) => n + " weeks in a row with 3+ workouts" },
  bedtime: { title: "Regular bedtime", unit: (n) => (n === 1 ? "night" : "nights"), tint: "var(--sleep)",
    sentence: (n) => n + " nights in a row near your usual bedtime" },
};
function allStreaks(nights, workouts) {
  const today = dayKey(new Date());
  const sleep = dailyStreak(nights.map((night) => ({ day: night.wakeDay, kept: (night.rest ?? night.score?.total ?? 0) >= 85 })), today);
  const workoutsStreak = weeklyStreak(workouts.map((w) => w.startTs));
  const bedtime = dailyStreak(bedtimeNights(nights).map((entry) => ({ day: entry.night.wakeDay, kept: entry.kept })), today);
  return { sleep, workouts: workoutsStreak, bedtime };
}
function streakCard(key, streak, note) {
  const info = STREAK_INFO[key];
  const best = streak.current >= streak.longest && streak.current > 1 ? "Your best yet"
    : streak.longest > streak.current ? (streak.longest - streak.current) + " more for your best (" + streak.longest + ")" : "";
  return h("div", { class: "streak" },
    h("div", { class: "flame" + (streak.current ? "" : " off"), style: `--c:${info.tint}`, text: streak.current ? String(streak.current) : "–" }),
    h("div", { class: "mid" },
      h("div", { text: info.title }),
      h("small", { text: streak.current >= 1 ? info.sentence(streak.current) : "No run yet" }),
      h("div", { class: "dots", role: "img", "aria-label": "The last " + streak.recent.length + " " + (key === "workouts" ? "weeks" : "nights") },
        streak.recent.map((value) => h("i", { class: value === true ? "on" : value === false ? "miss" : "", style: `--c:${info.tint}` }))),
      note || best ? h("small", { text: note || best }) : null));
}
// The quiet line under a head when a run is on (patch 264), only on today's page and only at 2 or more.
function streakLine(key, streak) {
  if (streak.current < 2) return null;
  const info = STREAK_INFO[key];
  return h("div", { class: "sline", style: `--c:${info.tint}` }, iconSvg("bolt", 13),
    h("span", null, h("b", { text: info.sentence(streak.current) })));
}

// ---------- a part's head (option B): the label, one big figure, its key figures under it ----------

function partHead(lbl, big, unit, sub, keys) {
  return h("div", { class: "head" },
    h("div", { class: "lbl", text: lbl }),
    h("div", { class: "big" }, big == null ? "–" : big, unit && big != null ? h("span", { text: unit }) : null),
    sub ? h("div", { class: "sub", text: sub }) : null,
    keys && keys.length ? h("div", { class: "k" }, keys.map(([label, value]) => h("div", null, h("b", { text: value }), label))) : null);
}

// ---------- Sleep ----------

const SLEEP_PARTS = [
  { id: "night", title: "Night", hint: "asleep stages score tonight" },
  { id: "stages", title: "Stages", hint: "deep rem light awake" },
  { id: "score", title: "Score", hint: "duration regularity interruptions" },
  { id: "heart", title: "Heart", hint: "overnight heart rate resting hrv" },
  { id: "bedtimes", title: "Bedtimes", hint: "usual bedtime regular" },
  { id: "recent", title: "Recent", hint: "nights history two weeks" },
];

async function sleepPart(id, night, nights, streaks) {
  if (!night) {
    return h("div", { class: "cards" }, card("No night ended on this day", null,
      h("div", { class: "empty", text: "A night belongs to the day you woke up on. Step back a day for the one before." })));
  }
  const inBed = night.inBedMin || 1;
  const stageRows = () => card("Time in each stage", null,
    [["deep", "Deep", night.deepMin], ["rem", "REM", night.remMin], ["light", "Light", night.lightMin], ["awake", "Awake", night.awakeMin]]
      .map(([key, name, minutes]) => row(name, [duration(minutes), " ", h("small", { text: whole(((minutes || 0) / inBed) * 100) + " %" })], null, `var(--${key})`)));
  const hrCard = () => night.hr && night.hr.length > 1
    ? card("Heart rate overnight", "5 minute averages", line(night.hr, { from: night.startTs, to: night.endTs, tint: "var(--heart)", gap: 900,
        formatX: clock, formatY: (v) => whole(v) + " bpm", labels: [clock(night.startTs), clock(night.endTs)] })) : null;
  const score = night.score || {};

  if (id === "night") {
    const blocks = [partHead(dayNear(night.wakeDay) === "Today" ? "Tonight's sleep" : "Night of " + dayShort(night.wakeDay),
      night.rest == null ? null : whole(night.rest), night.rest == null ? null : "/100",
      night.open ? `Still being scored, data up to ${clock(night.endTs)}.` : `${duration(night.asleepMin)} asleep of ${duration(night.inBedMin)} in bed.`,
      [["Asleep", duration(night.asleepMin)], ["In bed", duration(night.inBedMin)], ["Efficiency", whole((night.asleepMin / inBed) * 100) + " %"],
        ["Awake", duration(night.awakeMin)]])];
    if (night.wakeDay === dayKey(new Date())) blocks.push(streakLine("sleep", streaks.sleep));
    return h("div", null, ...blocks, h("div", { class: "cards" },
      h("div", { class: "card wide" }, h("header", null, h("h3", { text: "Stages" }),
        h("span", { text: clock(night.startTs) + " to " + clock(night.endTs) + (night.open ? " so far" : "") + (night.edited ? " · corrected" : "") })),
        stageLanes(night)),
      stageRows(),
      card("The night", null, h("div", { class: "tiles" },
        tile("Resting HR", whole(night.restingHr), "bpm"), tile("HRV", whole(night.hrv), "ms"),
        tile("Breathing", night.resp == null ? "–" : fixed(night.resp, 1), "/min"),
        tile("Blood oxygen", night.spo2 == null ? "–" : fixed(night.spo2, 0), "%"),
        tile("Skin temp", night.skinTempC == null ? "–" : fixed(night.skinTempC, 1), "°C"),
        tile("Interruptions", whole(score.interruptions)))),
      hrCard()));
  }
  if (id === "stages") {
    return h("div", null,
      partHead("Time asleep", duration(night.asleepMin), "", `${duration(night.deepMin)} deep · ${duration(night.remMin)} REM · ${duration(night.lightMin)} light`,
        [["Deep", whole(((night.deepMin || 0) / inBed) * 100) + " %"], ["REM", whole(((night.remMin || 0) / inBed) * 100) + " %"],
          ["Light", whole(((night.lightMin || 0) / inBed) * 100) + " %"], ["Awake", whole(((night.awakeMin || 0) / inBed) * 100) + " %"]]),
      h("div", { class: "cards" },
        h("div", { class: "card wide" }, h("header", null, h("h3", { text: "The night, stage by stage" }), h("span", null)), stageLanes(night)),
        stageRows()));
  }
  if (id === "score") {
    const [rest] = await Promise.all([series("trend:rest", 30)]);
    return h("div", null,
      partHead("Sleep score", night.rest == null ? null : whole(night.rest), night.rest == null ? null : "/100",
        score.band ? "Band: " + score.band : null,
        [["Duration", score.duration == null ? "–" : whole(score.duration) + " /50"],
          ["Bedtime", score.bedtime == null ? "–" : whole(score.bedtime) + " /30"],
          ["Interruptions", score.interruptions == null ? "–" : whole(score.interruptions) + " /20"]]),
      h("div", { class: "cards" },
        card("How it is built", "The app's Apple-style score",
          row("Duration", score.duration == null ? "–" : whole(score.duration), "of 50, against a full night", "var(--sleep)"),
          row("Bedtime regularity", score.bedtime == null ? "–" : whole(score.bedtime),
            score.bedtime == null ? "Needs three nights on record" : "of 30, near your usual bedtime", "var(--sleep)"),
          row("Interruptions", score.interruptions == null ? "–" : whole(score.interruptions), "of 20, fewer wake-ups score more", "var(--sleep)"),
          h("div", { class: "row sum" }, h("div", { class: "k", text: "Total" }), h("div", { class: "v" }, night.rest == null ? "–" : whole(night.rest), " ", h("small", { text: "/100" })))),
        card("Score, 30 days", null, dayBars(rest, { days: 30, tint: "var(--sleep)", format: whole, height: 100 }))));
  }
  if (id === "heart") {
    return h("div", null,
      partHead("Overnight heart", night.restingHr == null ? null : whole(night.restingHr), "bpm", "Resting, from the night",
        [["HRV", night.hrv == null ? "–" : whole(night.hrv) + " ms"], ["Breathing", night.resp == null ? "–" : fixed(night.resp, 1) + " /min"],
          ["Skin temp", night.skinTempC == null ? "–" : fixed(night.skinTempC, 1) + " °C"]]),
      h("div", { class: "cards" }, hrCard() || card("Heart rate overnight", null, h("div", { class: "empty", text: "No readings for this night" })),
        card("Figures", null, h("div", { class: "tiles" }, tile("Resting", whole(night.restingHr), "bpm"), tile("HRV", whole(night.hrv), "ms"),
          tile("Breathing", night.resp == null ? "–" : fixed(night.resp, 1), "/min"), tile("Skin temp", night.skinTempC == null ? "–" : fixed(night.skinTempC, 1), "°C")))));
  }
  if (id === "bedtimes") {
    const rows = bedtimeNights(nights).slice(-14).reverse();
    const latest = score.averageBedtimeMin == null ? null : score.averageBedtimeMin;
    return h("div", null,
      partHead("Usual bedtime", latest == null ? null : minClock(latest), "",
        latest == null ? "Three nights on record first" : "The mean of the nights before, from the sleep score",
        [["Window", "±" + BEDTIME_WINDOW + " min"], ["On record", count(rows.length, "night")]]),
      h("div", { class: "cards" }, card("Recent bedtimes", "Within " + BEDTIME_WINDOW + " minutes of the usual",
        rows.length ? rows.map(({ night: entry, onset, usual, kept }) => row(dayNear(entry.wakeDay),
          [minClock(onset), " ", h("small", { text: (circularDifference(onset, usual) >= 0 ? "+" : "−") + whole(Math.abs(circularDifference(onset, usual))) + " min" })],
          kept ? null : "Outside the window", kept ? "var(--sleep)" : "var(--faint)"))
          : h("div", { class: "empty", text: "Not enough nights yet" }))));
  }
  // recent
  const [sleep] = await Promise.all([series("trend:sleep", 14)]);
  return h("div", null,
    partHead("Recent nights", sleep.length ? duration(mean(sleep.map((p) => p[1]))) : null, sleep.length ? "average" : null,
      count(sleep.length, "night") + " in two weeks",
      [["Longest run", (streaks.sleep.longest || 0) + " nights"], ["Best score", whole(Math.max(0, ...nights.map((n) => n.rest ?? 0)))] ]),
    h("div", { class: "cards" },
      card("Time asleep", "14 days", dayBars(sleep, { days: 14, tint: "var(--sleep)", format: duration })),
      card("The nights", nights.length + " on record", nights.slice(0, 14).map((entry) => row(dayNear(entry.wakeDay),
        [duration(entry.asleepMin), " ", h("small", { text: entry.rest == null ? "" : "· " + whole(entry.rest) })],
        clock(entry.startTs) + " to " + clock(entry.endTs), "var(--sleep)" )))));
}

async function sleepView(argument) {
  const nights = (await api("nights?limit=400", true)).nights;   // newest first
  const current = pickPart("sleep", SLEEP_PARTS, argument);
  const top = h("div", { class: "topbar" }, h("h1", { text: "Sleep" }));
  if (!nights.length) return page("var(--sleep)", top, sectionBar("sleep", SLEEP_PARTS, current), noData());
  state.night = Math.min(state.night, nights.length - 1);
  const night = nights[state.night];
  const workouts = (await api("workouts")).workouts;
  const streaks = allStreaks(nights, workouts);
  return page("var(--sleep)",
    h("div", { class: "topbar" }, h("div", null, h("div", { class: "sub", text: "Woke " + dayLong(night.wakeDay) }), h("h1", { text: "Sleep" })),
      arrowButtons(state.night < nights.length - 1 ? () => { state.night++; render(); } : null, state.night > 0 ? () => { state.night--; render(); } : null,
        ["Earlier night", "Later night"])),
    sectionBar("sleep", SLEEP_PARTS, current),
    await sleepPart(current, night, nights, streaks));
}// ---------- Strain ----------

const STRAIN_PARTS = [
  { id: "activity", title: "Activity", hint: "strain active kcal steps workouts" },
  { id: "history", title: "History", hint: "workouts past days" },
  { id: "goals", title: "Goals", hint: "streaks runs sleep workouts bedtime" },
];

// One workout as the phone lists it (patch 264): the day's facts on the left, the energy on the right. The
// vault carries no strain and no heart-zone series per workout, so the row shows the app's own fallback:
// kcal on the right, and avg/max heart rate and steps among the facts. The app's zone strip needs data the
// sync does not send, so it stays on the phone.
function workoutRow(w, opts) {
  const facts = [clock(w.startTs)];
  if (w.durationS != null) facts.push(duration(w.durationS / 60));
  if (w.distanceM) facts.push(fixed(w.distanceM / 1000, w.distanceM < 10000 ? 2 : 1) + " km");
  if (w.steps != null) facts.push(whole(w.steps) + " steps");
  if (w.avgHr != null) facts.push("avg " + whole(w.avgHr) + " bpm");
  else if (w.maxHr != null) facts.push("max " + whole(w.maxHr) + " bpm");
  const label = opts && opts.day ? dayNear(opts.day) : w.energyKcal == null ? "" : "kcal";
  return h("div", { class: "wk" },
    h("div", { class: "ic", style: "--c:var(--energy)" }, iconSvg("bolt", 16)),
    h("div", { class: "mid" },
      h("div", { class: "t" },
        h("b", { text: w.title || w.sport || "Workout" }),
        h("span", { class: "n", text: w.energyKcal == null ? "–" : whole(w.energyKcal) })),
      h("div", { class: "d" },
        h("span", { text: facts.join(" · ") }),
        h("span", { text: label }))));
}

// The Strain head (patch 265): Strain in a ring, the day's Strain figure in the
// middle, active / total / steps beneath. The app's inner ring is active energy against the Move goal; the
// goal lives on the phone and is not in the sync payload, so the ring here is the single Strain ring rather
// than a second ring against a figure the dashboard does not have.
function strainHead(day) {
  const fraction = day.effort == null ? 0 : Math.min(1, Math.max(0, day.effort / 100));
  const today = day.day === dayKey(new Date());
  return h("div", { class: "head" },
    h("div", { class: "rings" },
      h("div", { class: "dial", role: "img", "aria-label": day.effort == null ? "No strain yet" : "Strain " + (day.effortText || fixed(day.effort, 0)) },
        s("svg", { viewBox: "0 0 204 204" },
          arc("var(--raised)", 0, C),
          day.effort == null ? null : arc("var(--energy)", 0, Math.max(0.5, fraction * C), { "stroke-linecap": "round" })),
        h("div", { class: "mid" }, h("div", { class: "big", text: day.effortText || "–" }), h("div", { class: "cap", text: "Strain" })))),
    h("div", { class: "figures" },
      h("div", null, h("b", { text: whole(day.active) }), "Active kcal"),
      h("div", null, h("b", { text: whole(day.total) }), today ? "Total so far" : "Total"),
      h("div", null, h("b", { text: whole(day.steps) }), "Steps")));
}

async function strainPart(id, data, workouts) {
  if (id === "activity") {
    const { day } = data;
    const [energy, steps] = await Promise.all([series("trend:energy", 14), series("trend:steps", 14)]);
    const dayWorkouts = workouts.filter((w) => w.day === day.day);
    return h("div", null, strainHead(day),
      h("div", { class: "cards" },
        card("The day", day.energySource || null,
          row("Active", [whole(day.active), " ", h("small", { text: "kcal" })], "Movement above rest", "var(--energy)"),
          row("Resting", [whole(day.resting), " ", h("small", { text: "kcal" })], "What the body burns at rest", "var(--raised)"),
          h("div", { class: "row sum" }, h("div", { class: "k", text: "Total" }), h("div", { class: "v" }, whole(day.total), " ", h("small", { text: "kcal" })))),
        dayWorkouts.length ? card("Workouts", count(dayWorkouts.length, "workout"), dayWorkouts.map((w) => workoutRow(w))) : null,
        card("Active by hour", null, hourBars(day.hourly || new Array(24).fill(0), "var(--energy)")),
        card("Active, 14 days", null, dayBars(energy, { days: 14, tint: "var(--energy)", format: (v) => whole(v) + " kcal" })),
        card("Steps", day.stepsSource || null, h("div", { class: "figure" }, whole(day.steps)),
          dayBars(steps, { days: 14, tint: "var(--vitals)", format: whole, height: 90 }))));
  }
  if (id === "history") {
    const recent = workouts.slice(0, 120);
    const totalKcal = recent.reduce((sum, w) => sum + (w.energyKcal || 0), 0);
    const totalMin = recent.reduce((sum, w) => sum + (w.durationS || 0), 0) / 60;
    const byDay = new Map();
    for (const w of recent) { if (!byDay.has(w.day)) byDay.set(w.day, []); byDay.get(w.day).push(w); }
    return h("div", null,
      partHead("Workouts", recent.length ? count(recent.length, "workout") : null, "", "The most recent on the phone",
        [["Energy", whole(totalKcal) + " kcal"], ["Time", duration(totalMin)], ["Days", count(byDay.size, "day")]]),
      h("div", { class: "cards" },
        h("div", { class: "card wide" },
          [...byDay].map(([day, list]) => h("div", null,
            h("h4", { class: "group", style: "margin:14px 4px 4px", text: dayNear(day) }),
            list.map((w) => workoutRow(w)))))));
  }
  // goals
  const streaks = allStreaks(data.nights, workouts);
  const running = Object.entries(streaks).filter(([, streak]) => streak.current >= 2);
  const best = running.sort((a, b) => b[1].current - a[1].current)[0];
  return h("div", null,
    partHead("Streaks", best ? best[1].current : null, best ? STREAK_INFO[best[0]].unit(best[1].current) : null,
      best ? STREAK_INFO[best[0]].sentence(best[1].current) : "A run shows here once it reaches two.",
      Object.entries(streaks).map(([key, streak]) => [STREAK_INFO[key].title, streak.current ? String(streak.current) : "–"])),
    h("div", { class: "cards" },
      card("Sleep 85+", null, streakCard("sleep", streaks.sleep)),
      card("3 workouts a week", null, streakCard("workouts", streaks.workouts)),
      card("Regular bedtime", null, streakCard("bedtime", streaks.bedtime,
        "Nights asleep within " + BEDTIME_WINDOW + " minutes of the usual bedtime.")),
      card("Move goal", null, h("div", { class: "empty", text: "The move goal lives on the phone and is not part of what it syncs here, so the move streak stays there." }))));
}

async function strainView(argument) {
  const data = await loadDay();
  if (!data) return page("var(--energy)", h("div", { class: "topbar" }, h("h1", { text: "Strain" })), noData());
  const current = pickPart("strain", STRAIN_PARTS, argument);
  let workouts, nights = [];
  if (current === "activity") workouts = data.workouts;
  else {
    const [all, nightsData] = await Promise.all([api("workouts"), api("nights?limit=400")]);
    workouts = all.workouts; nights = nightsData.nights;
  }
  return page("var(--energy)",
    h("div", { class: "topbar" }, h("div", null, h("div", { class: "sub", text: dayLong(data.day.day) }), h("h1", { text: "Strain" })),
      current === "activity" ? await dayNav() : null),
    sectionBar("strain", STRAIN_PARTS, current),
    await strainPart(current, { day: data.day, nights }, workouts));
}

// ---------- Health ----------

const HEALTH_PARTS = [
  { id: "charge", title: "Charge", hint: "recovery score rest" },
  { id: "heart", title: "Heart", hint: "resting heart rate hrv" },
  { id: "vitals", title: "Vitals", hint: "blood oxygen breathing skin temperature" },
];

async function healthPart(id, day) {
  if (id === "charge") {
    const [charge, rest] = await Promise.all([series("trend:charge", 30), series("trend:rest", 30)]);
    return h("div", null,
      partHead("Charge", day.charge == null ? null : whole(day.charge), day.charge == null ? null : "/100",
        day.chargeCaption || "Your recovery score for the day.",
        [["Rest", whole(day.rest)], ["Strain", day.effortText || "–"]]),
      h("div", { class: "cards" },
        card("Charge", "30 days", dayBars(charge, { days: 30, tint: "var(--good)", format: whole, height: 110 })),
        card("Rest", "30 days · the night's sleep score", dayBars(rest, { days: 30, tint: "var(--sleep)", format: whole, height: 110 }))));
  }
  if (id === "heart") {
    const hr = day.hr || [];
    const vital = (key) => (day.vitals || []).find((v) => v.key === key) || {};
    const resting = day.restingHr != null ? day.restingHr : vital("rhr").value;
    const hrv = day.hrv != null ? day.hrv : vital("hrv").value;
    const low = hr.length ? Math.min(...hr.map((p) => p[2])) : null, high = hr.length ? Math.max(...hr.map((p) => p[3])) : null;
    const latest = hr.length ? hr[hr.length - 1][1] : null;
    const [rhr, hrvSeries] = await Promise.all([series("trend:rhr", 30), series("trend:hrv", 30)]);
    const start = day.dayStartTs;
    return h("div", null,
      partHead(resting != null ? "Resting heart rate" : latest != null ? "Heart rate" : "Heart rate",
        resting != null ? resting : latest, "bpm",
        low != null ? `Ranged from ${whole(low)} to ${whole(high)} bpm today.` : "Readings appear once the strap has synced.",
        [["HRV", hrv == null ? "–" : whole(hrv) + " ms"], ["Lowest", whole(low)], ["Highest", whole(high)], ["Latest", whole(latest)]]),
      h("div", { class: "cards" },
        h("div", { class: "card wide" }, h("header", null, h("h3", { text: "The day" }), h("span", { text: "5 minute averages" })),
          line(hr.map((p) => [p[0], p[1]]), { from: start, to: start + 86400, tint: "var(--heart)", gap: 900,
            formatX: clock, formatY: (v) => whole(v) + " bpm", labels: ["00", "06", "12", "18", "24"] })),
        card("Resting heart rate", "30 days", dayBars(rhr, { days: 30, tint: "var(--heart)", format: (v) => whole(v) + " bpm", height: 100 })),
        card("Heart rate variability", "30 days · strap", dayBars(hrvSeries, { days: 30, tint: "var(--heart)", format: (v) => whole(v) + " ms", height: 100 }))));
  }
  // vitals
  const vitals = (day.vitals || []).filter((v) => v.key !== "spo2raw");
  const measured = vitals.filter((v) => v.value != null);
  return h("div", null,
    partHead("Vitals", vitals.length ? measured.length : null, vitals.length ? "of " + vitals.length : null,
      measured.length ? "The latest reading the strap has for each, and the night it came from." : "They appear after a night the strap has synced.",
      vitals.map((v) => [v.label, v.value == null ? "–" : (v.text || fixed(v.value, 1)) + " " + (v.unit || "")])),
    h("div", { class: "cards" },
      card("Readings", null, vitals.length ? vitals.map((v) => row(v.label, v.value == null ? h("small", { text: "No reading" })
        : [v.text || fixed(v.value, 1), " ", h("small", { text: v.unit })], v.day ? dayNear(v.day) : null, "var(--vitals)"))
        : h("div", { class: "empty", text: "Nothing synced yet" }))));
}

async function healthView(argument) {
  const data = await loadDay();
  if (!data) return page("var(--heart)", h("div", { class: "topbar" }, h("h1", { text: "Health" })), noData());
  const current = pickPart("health", HEALTH_PARTS, argument);
  return page("var(--heart)",
    h("div", { class: "topbar" }, h("div", null, h("div", { class: "sub", text: dayLong(data.day.day) }), h("h1", { text: "Health" })), await dayNav()),
    sectionBar("health", HEALTH_PARTS, current),
    await healthPart(current, data.day));
}// ---------- Progress ----------

const PROGRESS_PARTS = [
  { id: "overview", title: "Overview", hint: "all trends at a glance" },
  { id: "sleep", title: "Sleep", hint: "time asleep rest score" },
  { id: "charge", title: "Charge", hint: "recovery" },
  { id: "heart", title: "Heart", hint: "resting heart rate hrv" },
  { id: "activity", title: "Activity", hint: "active energy steps" },
  { id: "learned", title: "Learned", hint: "nightly fit parameters" },
  { id: "metrics", title: "All metrics", hint: "every metric on record" },
  { id: "noticed", title: "Noticed", hint: "what kern told you" },
];

const TRENDS = [["trend:energy", "Active energy", "var(--energy)", (v) => whole(v), "kcal"], ["trend:sleep", "Sleep", "var(--sleep)", duration, ""],
  ["trend:rest", "Rest", "var(--sleep)", whole, ""], ["trend:charge", "Charge", "var(--good)", whole, ""],
  ["trend:rhr", "Resting heart rate", "var(--heart)", whole, "bpm"], ["trend:hrv", "Heart rate variability", "var(--heart)", whole, "ms"],
  ["trend:steps", "Steps", "var(--vitals)", whole, ""]];
const RANGES = [[7, "Week"], [30, "Month"], [90, "3 Months"], [365, "Year"]];

function rangePicker(current, choose, withDay) {
  return h("div", { class: "seg", role: "group", "aria-label": "Range" }, (withDay ? [[1, "Day"]].concat(RANGES) : RANGES).map(([days, name]) =>
    h("button", { class: days === current ? "on" : "", "aria-pressed": days === current, text: name, onclick: () => choose(days) })));
}

// One trend as a card: the average of the range, then the days.
function trendCard([id, title, tint, format, unit], points, range) {
  const average = points.length ? mean(points.map((p) => p[1])) : null;
  return h("a", { class: "card", href: "#/metric/" + encodeURIComponent(id) },
    h("header", null, h("h3", { text: title }), h("span", { text: points.length ? count(points.length, "day") : "" })),
    h("div", { class: "figure" }, average == null ? "–" : format(average), h("span", { text: (unit ? unit + " " : "") + "average" })),
    dayBars(points, { days: range, tint, format: (v) => format(v) + (unit ? " " + unit : ""), height: 96 }));
}

async function progressPart(id) {
  const picker = rangePicker(state.range, (days) => { state.range = days; render(); });
  if (id === "overview") {
    const all = await Promise.all(TRENDS.map(([trendId]) => series(trendId, state.range)));
    return h("div", null, picker,
      h("div", { class: "cards" }, TRENDS.map((trend, i) => trendCard(trend, all[i], state.range))));
  }
  if (id === "sleep" || id === "charge" || id === "heart" || id === "activity") {
    const wanted = { sleep: ["trend:sleep", "trend:rest"], charge: ["trend:charge"], heart: ["trend:rhr", "trend:hrv"],
      activity: ["trend:energy", "trend:steps"] }[id];
    const all = await Promise.all(wanted.map((trendId) => series(trendId, state.range)));
    return h("div", null, picker,
      h("div", { class: "cards" }, wanted.map((trendId, i) => trendCard(TRENDS.find((t) => t[0] === trendId), all[i], state.range))));
  }
  if (id === "learned") {
    const learned = await fetchJSON("learned").catch(() => ({}));
    const params = Object.entries(learned.params || {});
    return h("div", null,
      partHead("Learned", params.length ? count(params.length, "parameter") : null, "",
        learned.at ? "What the nightly fit last wrote, " + ago(learned.at) + "." : "The nightly fit has not written anything yet.", null),
      h("div", { class: "cards" }, card("Parameters", "Applied by the phone",
        params.length ? params.map(([key, value]) => row(key, typeof value === "number" ? fixed(value, 3) : String(value)))
          : h("div", { class: "empty", text: "Nothing learned yet" }))));
  }
  if (id === "metrics") {
    const list = await api("metrics");
    const groups = new Map();
    for (const metric of list.metrics.filter((m) => m.source !== "trend")) {
      if (!groups.has(metric.category)) groups.set(metric.category, []);
      groups.get(metric.category).push(metric);
    }
    return h("div", null, [...groups].map(([category, metrics]) => h("div", null,
      h("h4", { class: "group", text: category }),
      h("div", { class: "cards" }, h("section", { class: "card wide" }, metrics.map((metric) =>
        h("a", { class: "row", href: "#/metric/" + encodeURIComponent(metric.id) },
          h("div", { class: "k" }, h("i", { class: "dot", style: `--c:${color(metric.category)}` }),
            h("div", null, metric.title, h("small", { text: ({ "apple-health": "Apple Health", "my-whoop": "Strap" }[metric.source] || metric.source) + " · " + count(metric.count, "day") }))),
          h("div", { class: "v" }, metric.latest ? [metricText(metric, metric.latest.value), " ", h("small", { text: metricUnit(metric) + " · " + dayNear(metric.latest.day) })] : "–"))))))));
  }
  // noticed
  const today = await api("today", true);
  const notices = (today.day && today.day.notices) || [];   // LOCAL PATCH 166: [ts, kind, title, body], newest first
  return h("div", null,
    partHead("Noticed", notices.length ? count(notices.length, "note") : null, "",
      "What Kern tells you on the phone lands here.", null),
    h("div", { class: "cards" }, card("Notices", notices.length ? "90 days" : null,
      notices.length ? notices.slice(0, 30).map(([ts, kind, title, body]) => row(title,
        new Date(ts * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }), body || kind))
        : h("div", { class: "empty", text: "Nothing noticed yet" }))));
}

async function progressView(argument) {
  const current = pickPart("progress", PROGRESS_PARTS, argument);
  return page("var(--accent)",
    h("div", { class: "topbar" }, h("div", null,
      h("div", { class: "sub", text: current === "overview" || ["sleep", "charge", "heart", "activity"].includes(current) ? "Ending " + dayNear(endKey()).toLowerCase() : null }),
      h("h1", { text: "Progress" })),
      ["overview", "sleep", "charge", "heart", "activity"].includes(current) ? await dayNav() : null),
    sectionBar("progress", PROGRESS_PARTS, current),
    await progressPart(current));
}

// ---------- More (sync, backups, appearance, encryption) ----------

function themePicker() {
  let current = "system";
  try { current = localStorage.getItem("kern.theme") || "system"; } catch (error) { /* ignore */ }
  return h("div", { class: "seg", role: "group", "aria-label": "Appearance", style: "margin:4px 0 0" },
    [["system", "Match device"], ["light", "Light"], ["dark", "Dark"]].map(([key, name]) => h("button", { class: key === current ? "on" : "", "aria-pressed": key === current, text: name,
      onclick: () => { try { localStorage.setItem("kern.theme", key); } catch (error) { /* ignore */ } applyTheme(); render(); } })));
}

async function moreView() {
  const [status] = await Promise.all([api("status", true)]);
  const last = status.lastIngest, backup = status.backups[0];
  return page("var(--accent)", h("div", { class: "topbar" }, h("h1", { text: "More" })),
    h("div", { class: "cards" },
      card("Sync", last ? ago(last.at) : "never",
        row("Last sync", last ? new Date(last.at * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "Not yet", last ? last.device : null),
        row("On record", whole(status.counts.point) + " readings", count(status.counts.metric, "metric") + " · " + count(status.counts.night, "night") + " · " + count(status.counts.day, "day"))),
      card("Backups", status.backups.length ? count(status.backups.length, "backup") + " kept" : "none yet",
        status.backups.length ? status.backups.slice(0, 5).map((b) => row(new Date(b.at * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }), bytes(b.size), b.name))
          : h("div", { class: "empty", text: "The phone uploads one a day" }),
        backup && Date.now() / 1000 - backup.at > 3 * 86400 ? h("p", { class: "note", style: "color:var(--bad)", text: "The newest backup is " + ago(backup.at) + ". Open Kern on the phone." }) : null,
        h("p", { class: "note", text: "Each one is a complete .noopbak the app restores from Settings. They are kept on the server's disk." })),
      card("Appearance", null, themePicker()),
      card("Encryption", "on this browser",
        h("p", { class: "note", text: "Figures are sealed on the phone and opened here with your passphrase. The server only holds the sealed copies." }),
        h("p", null, h("button", { class: "back", text: "Lock this browser", onclick: async () => { await forgetKey(); vault = null; render(); } })))));
}

// ---------- one metric, its own page ----------

async function metricView(id) {
  const metrics = (await api("metrics")).metrics;
  // Trend ids are not in the metrics table; they come from the TRENDS table of the Progress page.
  const trend = id.startsWith("trend:") ? TRENDS.find((t) => t[0] === id) : null;
  let metric = metrics.find((m) => m.id === id);
  // Minutes and seconds are formatted by the unit; the TRENDS table shows sleep as duration.
  if (!metric && trend) metric = { id, source: "trend", title: trend[1], category: "Trends", unit: id === "trend:sleep" ? "min" : trend[4], synthesized: true };
  if (!metric) return page("var(--accent)", h("a", { class: "back", href: "#/progress/metrics", text: "‹ Progress" }), headline("No Such Metric", "It may not have synced yet."));
  const tint = trend ? trend[2] : color(metric.category);
  const points = await series(id, state.metricRange);
  if (metric.synthesized) { const last = points[points.length - 1]; metric = { ...metric, count: points.length, latest: last ? { day: last[0], value: last[1] } : null }; }
  const values = points.map((p) => p[1]), unit = metricUnit(metric);
  const text = (v) => metricText(metric, v) + (unit ? " " + unit : "");
  return page(tint, h("a", { class: "back", href: id.startsWith("trend:") ? "#/progress" : "#/progress/metrics", text: id.startsWith("trend:") ? "‹ Progress" : "‹ All metrics" }),
    partHead(metric.title, metric.latest ? metricText(metric, metric.latest.value) : null, metric.latest ? unit : null,
      (metric.latest ? dayNear(metric.latest.day) + " · " : "") + ({ "apple-health": "From Apple Health.", "my-whoop": "Measured by the strap.", trend: "The strap's days, with Apple Health filling the days it did not measure." }[metric.source] || "Source: " + metric.source + "."),
      [["Days", whole(metric.count)], ["Latest", metric.latest ? metricText(metric, metric.latest.value) : "–"]]),
    rangePicker(state.metricRange, (days) => { state.metricRange = days; render(); }),
    h("div", { class: "cards" },
      h("div", { class: "card wide" }, h("header", null, h("h3", { text: RANGES.find((r) => r[0] === state.metricRange)[1] }),
        h("span", { text: count(values.length, "day") + " with a reading" })), dayBars(points, { days: state.metricRange, tint, format: text, height: 180 })),
      card("In this range", null, row("Average", values.length ? text(mean(values)) : "–"), row("Lowest", values.length ? text(Math.min(...values)) : "–"),
        row("Highest", values.length ? text(Math.max(...values)) : "–")),
      card("On record", null, row("Days", whole(metric.count)), row("Latest", metric.latest ? dayNear(metric.latest.day) : "–"))));
}

// ---------- shell ----------

const PARTS_OF = { sleep: SLEEP_PARTS, strain: STRAIN_PARTS, health: HEALTH_PARTS, progress: PROGRESS_PARTS };

function page(tint, ...kids) {
  document.documentElement.style.setProperty("--topic", tint);
  return h("div", { class: "page fade" }, kids);
}

function applyTheme() {
  let theme = "system";
  try { theme = localStorage.getItem("kern.theme") || "system"; } catch (error) { /* ignore */ }
  if (theme === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", theme);
}

// ---------- reports (Kern 1.1.4) ----------
// Problem reports from the app arrive at the separate kern-reports service; this page reads its folder through
// the server. Not sealed like the figures: a report is written to be read here.

state.reportFilter = state.reportFilter || "open";
const openLogs = new Set();

async function reportAction(id, method, suffix) {
  const response = await fetch("/api/v1/reports/" + id + (suffix || ""), { method, credentials: "same-origin", headers: { "X-Kern-Dash": "1" } });
  if (!response.ok) throw new Error("The server answered " + response.status);
  render();
}

// Apple's model codes as the phone names them (iPhone 11 onwards; an unknown code is shown as it is).
const IPHONES = {
  "iPhone12,1": "iPhone 11", "iPhone12,3": "iPhone 11 Pro", "iPhone12,5": "iPhone 11 Pro Max", "iPhone12,8": "iPhone SE (2nd gen)",
  "iPhone13,1": "iPhone 12 mini", "iPhone13,2": "iPhone 12", "iPhone13,3": "iPhone 12 Pro", "iPhone13,4": "iPhone 12 Pro Max",
  "iPhone14,4": "iPhone 13 mini", "iPhone14,5": "iPhone 13", "iPhone14,2": "iPhone 13 Pro", "iPhone14,3": "iPhone 13 Pro Max",
  "iPhone14,6": "iPhone SE (3rd gen)", "iPhone14,7": "iPhone 14", "iPhone14,8": "iPhone 14 Plus", "iPhone15,2": "iPhone 14 Pro",
  "iPhone15,3": "iPhone 14 Pro Max", "iPhone15,4": "iPhone 15", "iPhone15,5": "iPhone 15 Plus", "iPhone16,1": "iPhone 15 Pro",
  "iPhone16,2": "iPhone 15 Pro Max", "iPhone17,3": "iPhone 16", "iPhone17,4": "iPhone 16 Plus", "iPhone17,1": "iPhone 16 Pro",
  "iPhone17,2": "iPhone 16 Pro Max", "iPhone17,5": "iPhone 16e", "iPhone18,3": "iPhone 17", "iPhone18,1": "iPhone 17 Pro",
  "iPhone18,2": "iPhone 17 Pro Max", "iPhone18,4": "iPhone Air",
};
const phoneName = (code) => IPHONES[code] || code;

function reportCard(r) {
  const d = r.details || {};
  const when = new Date(r.received * 1000);
  const today = new Date().toDateString() === when.toDateString();
  const stamp = today ? "Today " + when.toLocaleTimeString(undefined, { timeStyle: "short" }) : when.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const [first, ...rest] = String(r.note || "").split(/(?<=[.!?])\s+/);
  // Kern 1.1.12: the kinds are whatever a reporter sent; anything but text is shown as text, never trusted to be.
  const diags = (Array.isArray(r.diagnostics) ? r.diagnostics : []).flatMap((x) => Array.isArray(x && x.kinds) ? x.kinds : []).map(String);
  const hangs = diags.filter((k) => k.startsWith("hang")).length, crashes = diags.filter((k) => k.startsWith("crash")).length;
  const diagTag = diags.length ? [hangs ? count(hangs, "freeze") : null, crashes ? count(crashes, "crash").replace("crashs", "crashes") : null,
    diags.length - hangs - crashes ? count(diags.length - hangs - crashes, "other iOS report") : null].filter(Boolean).join(", ") : null;
  const tags = [d.app, [phoneName(d.device), d.os].filter(Boolean).join(" · "), d.strap, diagTag, r.hasLog ? "strap log" + (r.logSpan ? " · " + r.logSpan : "") : null, r.night ? "last night" : null, r.contact ? "reply: " + r.contact : null, r.done ? "done" : null].filter(Boolean);
  const logBox = h("pre", { class: "rlog", hidden: !openLogs.has(r.id) });
  const loadLog = async () => {
    const response = await fetch("/api/v1/reports/" + r.id + "/log", { credentials: "same-origin" });
    logBox.textContent = response.ok ? await response.text() : "Could not load the log (" + response.status + ").";
  };
  if (openLogs.has(r.id)) loadLog();
  return h("div", { class: "card wide report" + (r.done ? " done" : "") },
    h("header", null, h("h3", { text: first }), h("span", { class: "num", text: r.id })),
    rest.length ? h("p", { class: "rnote", text: rest.join(" ") }) : null,
    h("div", { class: "rmeta" }, h("span", { text: stamp }), ...tags.map((t) => h("span", { class: "rtag", text: t }))),
    r.night ? h("details", { class: "rnight" }, h("summary", { text: "Last night's details" }), h("pre", { class: "rlog", text: JSON.stringify(r.night, null, 1) })) : null,
    r.hasLog ? logBox : null,
    r.hasDiag ? h("details", { class: "rnight" }, h("summary", { text: "Freezes and crashes iOS recorded" + (diagTag ? " · " + diagTag : "") }),
      h("pre", { class: "rlog", text: r.sym || (Array.isArray(r.diagnostics) ? r.diagnostics : []).map((x) => (Array.isArray(x && x.kinds) ? x.kinds : []).map(String).join(", ") + " · app version " + x.appVersion + " · " + new Date(x.at * 1000).toLocaleString()).join("\n")
        + "\n\nNot symbolicated yet: kern-reports/symbolicate.sh turns the call stacks into function names." }),
      h("p", null, h("a", { class: "back", href: "/api/v1/reports/" + r.id + "/diag?download=1", text: "Download iOS reports" }))) : null,
    h("div", { class: "ractions" },
      r.hasLog ? h("button", { class: "back", text: (openLogs.has(r.id) ? "Hide log" : "Show log") + " · " + whole(r.logLines || 0) + " lines", onclick: (e) => {
        if (openLogs.has(r.id)) { openLogs.delete(r.id); logBox.hidden = true; e.target.textContent = "Show log · " + whole(r.logLines || 0) + " lines"; }
        else { openLogs.add(r.id); logBox.hidden = false; logBox.textContent = "Loading…"; loadLog(); e.target.textContent = "Hide log · " + whole(r.logLines || 0) + " lines"; }
      } }) : null,
      r.hasLog ? h("a", { class: "back", href: "/api/v1/reports/" + r.id + "/log?download=1", text: "Download log" }) : null,
      h("button", { class: "back", text: r.done ? "Reopen" : "Mark done", onclick: () => reportAction(r.id, "POST", "/done") }),
      h("button", { class: "back", style: "color:var(--bad)", text: "Delete", onclick: () => { if (confirm("Delete report " + r.id + " and its log?")) reportAction(r.id, "DELETE"); } })));
}

// The open count beside "Reports" in the menu, refreshed on every page and every few minutes.
function reportBadge(open) {
  const link = document.querySelector('#nav a[data-tab="reports"] span');
  if (!link) return;
  let badge = link.querySelector(".nbadge");
  if (!open) { badge?.remove(); return; }
  if (!badge) { badge = h("b", { class: "nbadge" }); link.append(badge); }
  badge.textContent = open > 99 ? "99+" : String(open);
}
async function refreshReportBadge() {
  try { const { reports } = await fetchJSON("reports"); reportBadge(reports.filter((r) => !r.done).length); } catch (error) { /* signed out or no folder */ }
}
refreshReportBadge();
setInterval(refreshReportBadge, 5 * 60000);

async function reportsView() {
  const { reports, available } = await fetchJSON("reports");
  const open = reports.filter((r) => !r.done).length;
  reportBadge(open);
  const filters = [["open", "Open · " + open], ["done", "Done"], ["all", "All"]];
  const shown = reports.filter((r) => state.reportFilter === "all" || (state.reportFilter === "done") === !!r.done);
  return page("var(--accent)", h("div", { class: "topbar" }, h("h1", { text: "Reports" })),
    h("div", { class: "seg", role: "group", "aria-label": "Filter", style: "margin-bottom:14px" }, filters.map(([key, name]) =>
      h("button", { class: key === state.reportFilter ? "on" : "", "aria-pressed": key === state.reportFilter, text: name, onclick: () => { state.reportFilter = key; render(); } }))),
    h("div", { class: "cards" }, shown.length ? shown.map(reportCard)
      : h("div", { class: "card wide" }, h("div", { class: "empty", text: !available ? "The reports folder is not connected to this server." : state.reportFilter === "open" ? "Nothing open." : "No reports here." }))),
    h("p", { class: "note", text: "Sent from Kern under Settings › Help › Send a report. They arrive at a separate service with its own key, so they never touch sync or the backups." }));
}

// LOCAL PATCH 175: engine (engine.js, loaded first). The old pages keep answering under their new names.
const VIEWS = { sleep: sleepView, strain: strainView, health: healthView, progress: progressView, more: moreView, metric: metricView, engine: engineView, reports: reportsView };
const RENAMED = { today: "sleep", energy: "strain", trends: "progress", browse: "more" };
let turn = 0, shown = "";

async function render() {
  const [name = "sleep", argument] = location.hash.replace(/^#\/?/, "").split("/");
  const view = VIEWS[name] ? name : (RENAMED[name] && VIEWS[RENAMED[name]] ? RENAMED[name] : "sleep");
  // LOCAL PATCH 175: each algorithm page is its own view, so moving between them starts at the top.
  const key = view === "engine" && argument ? "engine/" + argument : view;
  const tab = view === "metric" ? "progress" : view;
  for (const link of document.querySelectorAll("#nav a[data-tab]")) {
    link.classList.toggle("on", link.dataset.tab === tab);
    if (link.dataset.tab === tab) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
  }
  const main = document.getElementById("view"), mine = ++turn;
  hideTip();
  // A different page starts from its skeleton; the same page reloading keeps what it shows until the new one is ready.
  if (shown !== key) main.replaceChildren(skeleton());
  try {
    const node = await VIEWS[view](argument ? decodeURIComponent(argument) : undefined);
    if (mine !== turn) return;
    if (shown === key) node.classList.remove("fade");
    main.replaceChildren(node);
    if (shown !== key) window.scrollTo(0, 0);
    shown = key;
  } catch (error) {
    if (mine !== turn) return;
    shown = "";
    if (error.message === "locked") { main.replaceChildren(unlockView()); main.querySelector("input")?.focus(); return; }
    main.replaceChildren(h("div", { class: "page" }, error.message === "signed-out"
      ? headline("Signed Out", "The sign in for this page has expired.")
      : headline("Could Not Load", error.message),
      h("p", { style: "text-align:center" }, h("button", { class: "back", text: "Reload", onclick: () => location.reload() }))));
  }
}

applyTheme();
window.addEventListener("hashchange", render);
// Fresh figures when the tab comes back to the front, at most once a minute.
let lastLoad = Date.now();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - lastLoad > 60000) { lastLoad = Date.now(); vaultAt = 0; if (vault) render(); }
});
render();