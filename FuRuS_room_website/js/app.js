import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getDatabase, ref, onValue, update, set
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { firebaseConfig } from "./firebase-config.js";

/* ═══════════════════════════ Firebase ═══════════════════════════ */
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

const ROOT = "room";
const controlRef = ref(db, `${ROOT}/control`);
const stateRef = ref(db, `${ROOT}/state`);
const deviceRef = ref(db, `${ROOT}/device`);

const DEVICE_TIMEOUT_MS = 40000;   // ESP heartbeat is every 15 s
const WRITE_THROTTLE_MS = 120;     // max ~8 writes/s while dragging sliders

const DEFAULTS = {
  builtin: { on: false },
  fixed: { on: false, brightness: 80 },
  light: { on: false },
  rgb: { on: false, r: 255, g: 60, b: 180, brightness: 80, mode: "static", speed: 50 },
  scene: null
};

const MODE_LABELS = {
  static: "Static", breathe: "Breathe", smooth: "Smooth", flash: "Flash",
  strobe: "Strobe", candle: "Candle", police: "Police"
};

const SWATCHES = [
  "#ff0000", "#ff6a00", "#ffc400", "#a6ff00", "#00ff6a", "#00e5ff",
  "#0077ff", "#3a00ff", "#9d00ff", "#ff00c8", "#ff3c64", "#ffb46e", "#ffffff"
];

const SCENES = {
  relax:   { light: { on: false }, fixed: { on: true, brightness: 30 }, builtin: { on: false },
             rgb: { on: true, r: 255, g: 110, b: 30, brightness: 60, mode: "breathe", speed: 15 } },
  movie:   { light: { on: false }, fixed: { on: false }, builtin: { on: false },
             rgb: { on: true, r: 40, g: 60, b: 255, brightness: 25, mode: "static" } },
  party:   { light: { on: false }, fixed: { on: false }, builtin: { on: true },
             rgb: { on: true, brightness: 100, mode: "flash", speed: 75 } },
  focus:   { light: { on: true }, fixed: { on: true, brightness: 100 }, builtin: { on: false },
             rgb: { on: true, r: 255, g: 255, b: 255, brightness: 60, mode: "static" } },
  romance: { light: { on: false }, fixed: { on: true, brightness: 12 }, builtin: { on: false },
             rgb: { on: true, r: 255, g: 20, b: 90, brightness: 55, mode: "breathe", speed: 12 } },
  ocean:   { light: { on: false }, fixed: { on: false }, builtin: { on: false },
             rgb: { on: true, brightness: 70, mode: "smooth", speed: 10 } },
  night:   { light: { on: false }, fixed: { on: false }, builtin: { on: false },
             rgb: { on: true, r: 255, g: 60, b: 10, brightness: 8, mode: "static" } }
};

/* ═══════════════════════════ State ═══════════════════════════ */
let control = clone(DEFAULTS);   // desired state (website ⇄ Firebase)
let applied = null;              // state confirmed by the ESP8266
let device = null;               // heartbeat info
let serverOffset = 0;
let wasOnline = null;
let wasConnected = null;
let listeners = [];
let lastOnCount = -1;

const queue = {};                // pending writes per device: { rgb: {...}, fixed: {...} }
let flushTimer = null;
let lastFlush = 0;

/* ═══════════════════════════ Helpers ═══════════════════════════ */
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];

function clone(o) { return JSON.parse(JSON.stringify(o)); }

function merge(base, extra) {
  const out = clone(base);
  if (!extra || typeof extra !== "object") return out;
  for (const [k, v] of Object.entries(extra)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object"
      ? merge(out[k], v) : v;
  }
  return out;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const toHex = (r, g, b) => "#" + [r, g, b].map(x => clamp(Math.round(x), 0, 255).toString(16).padStart(2, "0")).join("");
const fromHex = h => ({ r: parseInt(h.slice(1, 3), 16), g: parseInt(h.slice(3, 5), 16), b: parseInt(h.slice(5, 7), 16) });

function rgbToHue(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (!d) return 0;
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return Math.round((h * 60 + 360) % 360);
}

function hueToRgb(h) {
  const f = n => { const k = (n + h / 60) % 6; return 255 * (1 - Math.max(0, Math.min(k, 4 - k, 1))); };
  return { r: Math.round(f(5)), g: Math.round(f(3)), b: Math.round(f(1)) };
}

// Same timing formula as bySpeed() in the ESP8266 firmware
const bySpeed = (slow, fast, speed) => slow + (fast - slow) * (speed - 1) / 99;

function isDragging(el) { return document.activeElement === el && el.matches(":active"); }

function setSlider(el, value) {
  if (!isDragging(el)) el.value = value;
  const pct = ((el.value - el.min) / (el.max - el.min)) * 100;
  el.style.setProperty("--val", pct + "%");
}

function sameSection(a, b) {
  if (!a || !b) return false;
  return Object.keys(a).every(k => a[k] === b[k]);
}

/* ═══════════════════════════ Writes ═══════════════════════════ */
// Sends a change for one device (e.g. send("rgb", { r: 255 })). Writes are throttled
// and applied optimistically to the UI so it feels instant.
function send(section, fields) {
  control[section] = { ...control[section], ...fields };
  queue[section] = { ...(queue[section] || {}), ...fields };
  if (control.scene) {
    control.scene = null;
    queue.__scene = true;
  }
  render();
  if (!flushTimer) {
    const wait = Math.max(0, WRITE_THROTTLE_MS - (Date.now() - lastFlush));
    flushTimer = setTimeout(flush, wait);
  }
}

async function flush() {
  flushTimer = null;
  lastFlush = Date.now();
  const jobs = [];
  for (const [section, fields] of Object.entries(queue)) {
    delete queue[section];
    if (section === "__scene") jobs.push(set(ref(db, `${ROOT}/control/scene`), null));
    // One update per device keeps the stream events simple for the ESP8266
    else jobs.push(update(ref(db, `${ROOT}/control/${section}`), fields));
  }
  try { await Promise.all(jobs); }
  catch (e) { toast(friendlyError(e), "error"); }
}

// Replaces the whole control tree at once (scenes, all on/off)
async function sendAll(next, message) {
  for (const k of Object.keys(queue)) delete queue[k];
  control = merge(DEFAULTS, next);
  render();
  try {
    await set(controlRef, control);
    if (message) toast(message);
  } catch (e) { toast(friendlyError(e), "error"); }
}

/* ═══════════════════════════ Rendering ═══════════════════════════ */
function render() {
  const { rgb, fixed, light, builtin } = control;
  const hex = toHex(rgb.r, rgb.g, rgb.b);
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty("--rgb", hex);
  rootStyle.setProperty("--rgb-rgb", `${rgb.r}, ${rgb.g}, ${rgb.b}`);
  document.body.classList.toggle("rgb-off", !rgb.on);

  // RGB strip
  $("#rgbOn").checked = rgb.on;
  $("#card-rgb").classList.toggle("is-on", rgb.on);
  const orb = $("#orb");
  orb.classList.toggle("off", !rgb.on);
  orb.dataset.mode = rgb.mode;
  const durations = {
    breathe: bySpeed(7000, 900, rgb.speed),
    smooth: bySpeed(40000, 2500, rgb.speed),
    flash: bySpeed(2000, 150, rgb.speed) * 7,
    strobe: bySpeed(1200, 70, rgb.speed),
    police: bySpeed(1600, 400, rgb.speed)
  };
  orb.style.setProperty("--dur", (durations[rgb.mode] || 2000) + "ms");
  $("#hexLabel").textContent = hex.toUpperCase();
  $("#modeLabel").textContent = rgb.on ? MODE_LABELS[rgb.mode] || rgb.mode : "Off";
  if (!isDragging($("#colorInput"))) $("#colorInput").value = hex;
  setSlider($("#hue"), rgbToHue(rgb.r, rgb.g, rgb.b));
  setSlider($("#rgbBri"), rgb.brightness);
  $("#rgbBriOut").textContent = rgb.brightness + "%";
  setSlider($("#speed"), rgb.speed);
  $("#speedOut").textContent = rgb.speed + "%";
  $("#speed").disabled = rgb.mode === "static";
  $$(".swatch").forEach(s => s.classList.toggle("active", s.dataset.hex === hex));
  $$("#modes button").forEach(b => b.classList.toggle("active", b.dataset.mode === rgb.mode));

  // Room light
  const lb = $("#lightBtn");
  lb.classList.toggle("on", light.on);
  lb.setAttribute("aria-pressed", light.on);
  $("#lightText").textContent = light.on ? "On" : "Off";
  $("#lightText").classList.toggle("on", light.on);
  $("#card-light").classList.toggle("is-on", light.on);

  // Fixed LED
  $("#fixedOn").checked = fixed.on;
  $("#card-fixed").classList.toggle("is-on", fixed.on);
  setSlider($("#fixedBri"), fixed.brightness);
  $("#fixedBriOut").textContent = fixed.brightness + "%";
  $("#fixedBriBig").textContent = fixed.brightness;
  $("#beam").style.setProperty("--b", fixed.on ? (0.25 + 0.75 * fixed.brightness / 100).toFixed(2) : 0);

  // Built-in LED
  const seg = $(".segmented");
  seg.classList.toggle("on", builtin.on);
  seg.classList.toggle("off", !builtin.on);
  $$("[data-builtin]").forEach(b => b.classList.toggle("active", (b.dataset.builtin === "on") === builtin.on));
  $("#chipLed").classList.toggle("on", builtin.on);
  $("#card-builtin").classList.toggle("is-on", builtin.on);

  // Summary
  const count = [rgb.on, light.on, fixed.on, builtin.on].filter(Boolean).length;
  const countEl = $("#onCount");
  if (count !== lastOnCount) {
    countEl.textContent = count;
    if (lastOnCount !== -1) { countEl.classList.remove("bump"); void countEl.offsetWidth; countEl.classList.add("bump"); }
    lastOnCount = count;
  }
  $$(".scene").forEach(s => s.classList.toggle("active", s.dataset.scene === control.scene));

  renderSync();
}

function deviceOnline() {
  if (!device || !device.lastSeen) return false;
  return Date.now() + serverOffset - device.lastSeen < DEVICE_TIMEOUT_MS;
}

function renderSync() {
  const online = deviceOnline();
  for (const badge of $$("[data-sync]")) {
    const key = badge.dataset.sync;
    let cls, text;
    if (!online) { cls = "offline"; text = "Device offline"; }
    else if (queue[key] || !sameSection(control[key], applied && applied[key])) { cls = "pending"; text = "Syncing…"; }
    else { cls = "ok"; text = "Synced"; }
    badge.className = "sync " + cls;
    badge.textContent = text;
  }
}

function signalLabel(rssi) {
  if (rssi == null) return "—";
  const q = rssi >= -55 ? "Excellent" : rssi >= -67 ? "Good" : rssi >= -75 ? "Fair" : "Weak";
  return `${q} (${rssi} dBm)`;
}

function formatDuration(sec) {
  sec = Math.max(0, Math.floor(sec));
  const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${sec % 60}s`;
  return `${sec}s`;
}

function renderDevice() {
  const online = deviceOnline();
  const pill = $("#devicePill");
  pill.classList.toggle("online", online);
  pill.classList.toggle("offline", !online);
  $("#deviceText").textContent = online ? "ESP8266 online" : "ESP8266 offline";
  pill.title = online ? "ESP8266 online" : "ESP8266 offline";

  const now = Date.now() + serverOffset;
  const since = device && device.lastSeen ? (now - device.lastSeen) / 1000 : null;
  $("#infoStatus").textContent = online ? "Online" : "Offline";
  $("#infoStatus").style.color = online ? "var(--on)" : "var(--off)";
  $("#infoRssi").textContent = signalLabel(device && device.rssi);
  $("#infoIp").textContent = (device && device.ip) || "—";
  $("#infoUptime").textContent = online && device.uptime != null ? formatDuration(device.uptime + since) : "—";
  $("#infoSeen").textContent = since == null ? "Never" : since < 5 ? "Just now" : formatDuration(since) + " ago";
  $("#infoFw").textContent = (device && device.firmware) ? "v" + device.firmware : "—";

  if (wasOnline !== null && wasOnline !== online) {
    toast(online ? "ESP8266 is back online" : "ESP8266 went offline", online ? "ok" : "error");
  }
  wasOnline = online;
  renderSync();
}

function renderClock() {
  const d = new Date();
  $("#clock").textContent = d.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
  const h = d.getHours();
  $("#greeting").textContent = h < 5 ? "Good night" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

/* ═══════════════════════════ Toasts ═══════════════════════════ */
function toast(message, type = "ok") {
  const el = document.createElement("div");
  el.className = "toast " + type;
  el.innerHTML = `<svg class="ico"><use href="#${type === "error" ? "i-power" : "i-check"}"/></svg><span></span>`;
  el.querySelector("span").textContent = message;
  $("#toasts").appendChild(el);
  setTimeout(() => { el.classList.add("out"); el.addEventListener("animationend", () => el.remove(), { once: true }); }, 2800);
}

function friendlyError(e) {
  const code = (e && e.code) || "";
  if (code.includes("invalid-credential") || code.includes("wrong-password") || code.includes("user-not-found")) return "Wrong email or password";
  if (code.includes("too-many-requests")) return "Too many attempts, try again later";
  if (code.includes("network")) return "Network error, check your connection";
  if (code.includes("PERMISSION_DENIED") || /permission/i.test(e && e.message)) return "Permission denied (check database rules)";
  return (e && e.message) || "Something went wrong";
}

/* ═══════════════════════════ Theme ═══════════════════════════ */
function toggleTheme(e) {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  const apply = () => {
    document.documentElement.dataset.theme = next;
    localStorage.setItem("furus-theme", next);
    $('meta[name="theme-color"]').content = next === "dark" ? "#0b0d17" : "#eef0fa";
  };
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!document.startViewTransition || reduce) return apply();

  const rect = e.currentTarget.getBoundingClientRect();
  const x = e.clientX || rect.left + rect.width / 2;
  const y = e.clientY || rect.top + rect.height / 2;
  const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  document.startViewTransition(apply).ready.then(() => {
    document.documentElement.animate(
      { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] },
      { duration: 700, easing: "cubic-bezier(.22, 1, .36, 1)", pseudoElement: "::view-transition-new(root)" }
    );
  });
}

/* ═══════════════════════════ UI wiring ═══════════════════════════ */
function buildSwatches() {
  const wrap = $("#swatches");
  for (const hex of SWATCHES) {
    const b = document.createElement("button");
    b.className = "swatch";
    b.dataset.hex = hex;
    b.style.setProperty("--s", hex);
    b.setAttribute("aria-label", "Color " + hex);
    b.addEventListener("click", () => send("rgb", { ...fromHex(hex), on: true }));
    wrap.appendChild(b);
  }
}

function addRipple(e) {
  const btn = e.currentTarget;
  const rect = btn.getBoundingClientRect();
  const size = Math.max(rect.width, rect.height) * 2;
  const span = document.createElement("span");
  span.className = "ripple";
  span.style.width = span.style.height = size + "px";
  span.style.left = e.clientX - rect.left - size / 2 + "px";
  span.style.top = e.clientY - rect.top - size / 2 + "px";
  btn.appendChild(span);
  span.addEventListener("animationend", () => span.remove(), { once: true });
}

function wireUi() {
  buildSwatches();
  $$(".reveal").forEach((el, i) => el.style.setProperty("--i", i));
  $$(".btn, .icon-btn, .scene, .modes button").forEach(b => b.addEventListener("pointerdown", addRipple));
  $$(".theme-toggle").forEach(b => b.addEventListener("click", toggleTheme));

  // RGB
  $("#rgbOn").addEventListener("change", e => send("rgb", { on: e.target.checked }));
  $("#colorInput").addEventListener("input", e => send("rgb", { ...fromHex(e.target.value), on: true }));
  $("#hue").addEventListener("input", e => {
    setSlider(e.target, e.target.value);
    send("rgb", { ...hueToRgb(+e.target.value), on: true });
  });
  $("#rgbBri").addEventListener("input", e => send("rgb", { brightness: +e.target.value }));
  $("#speed").addEventListener("input", e => send("rgb", { speed: +e.target.value }));
  $$("#modes button").forEach(b => b.addEventListener("click", () => send("rgb", { mode: b.dataset.mode, on: true })));

  // Room light
  $("#lightBtn").addEventListener("click", () => {
    if (navigator.vibrate) navigator.vibrate(15);
    send("light", { on: !control.light.on });
  });

  // Fixed LED
  $("#fixedOn").addEventListener("change", e => send("fixed", { on: e.target.checked }));
  $("#fixedBri").addEventListener("input", e => send("fixed", { brightness: +e.target.value, on: true }));

  // Built-in LED
  $$("[data-builtin]").forEach(b => b.addEventListener("click", () => send("builtin", { on: b.dataset.builtin === "on" })));

  // Scenes & master buttons
  $$(".scene").forEach(b => b.addEventListener("click", () => {
    const name = b.dataset.scene;
    sendAll({ ...merge(control, SCENES[name]), scene: name }, `${b.textContent.trim()} scene activated`);
  }));
  $$("[data-all]").forEach(b => b.addEventListener("click", () => {
    const on = b.dataset.all === "on";
    const next = clone(control);
    for (const k of ["rgb", "fixed", "light", "builtin"]) next[k].on = on;
    next.scene = null;
    sendAll(next, on ? "All lights on" : "All lights off");
  }));

  // Auth
  $("#loginForm").addEventListener("submit", async e => {
    e.preventDefault();
    const btn = $("#loginBtn");
    btn.disabled = true;
    $("#loginError").textContent = "";
    try {
      await signInWithEmailAndPassword(auth, $("#email").value.trim(), $("#password").value);
    } catch (err) {
      $("#loginError").textContent = friendlyError(err);
      const card = $(".login-card");
      card.classList.remove("shake"); void card.offsetWidth; card.classList.add("shake");
    } finally {
      btn.disabled = false;
    }
  });
  $("#logoutBtn").addEventListener("click", () => signOut(auth));

  renderClock();
  setInterval(renderClock, 10000);
  setInterval(renderDevice, 5000);
}

/* ═══════════════════════════ Realtime listeners ═══════════════════════════ */
function startListening() {
  listeners.push(onValue(controlRef, snap => {
    const val = snap.val();
    if (val === null) {           // first run: create the default tree
      set(controlRef, DEFAULTS).catch(e => toast(friendlyError(e), "error"));
      return;
    }
    control = merge(DEFAULTS, val);
    // Keep not-yet-sent local edits so sliders don't jump back while dragging
    for (const [section, fields] of Object.entries(queue)) {
      if (section !== "__scene") control[section] = { ...control[section], ...fields };
    }
    render();
  }, e => toast(friendlyError(e), "error")));

  listeners.push(onValue(stateRef, snap => { applied = snap.val(); renderSync(); }));
  listeners.push(onValue(deviceRef, snap => { device = snap.val(); renderDevice(); }));
  listeners.push(onValue(ref(db, ".info/serverTimeOffset"), snap => { serverOffset = snap.val() || 0; renderDevice(); }));
  listeners.push(onValue(ref(db, ".info/connected"), snap => {
    const connected = !!snap.val();
    if (wasConnected === true && !connected) toast("Connection lost — reconnecting…", "error");
    if (wasConnected === false && connected) toast("Reconnected to Firebase");
    wasConnected = connected;
  }));
}

function stopListening() {
  listeners.forEach(unsub => unsub());
  listeners = [];
  wasOnline = null;
  wasConnected = null;
}

/* ═══════════════════════════ Boot ═══════════════════════════ */
wireUi();
render();

onAuthStateChanged(auth, user => {
  $("#splash").classList.add("done");
  if (user) {
    $("#login").classList.add("hidden");
    $("#app").classList.remove("hidden");
    startListening();
  } else {
    stopListening();
    $("#app").classList.add("hidden");
    $("#login").classList.remove("hidden");
  }
});
