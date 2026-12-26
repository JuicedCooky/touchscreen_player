import { init, observeProperties, command, setProperty, getProperty } from "tauri-plugin-libmpv-api";
import { open } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";

const OBSERVED_PROPERTIES = [
  ["pause", "flag"],
  ["time-pos", "double", "none"],
  ["duration", "double", "none"],
  ["media-title", "string", "none"],
  ["volume", "double"],
  ["mute", "flag"],
  ["idle-active", "flag"],
];

const VIDEO_EXTENSIONS = ["mp4", "mkv", "webm", "avi", "mov", "wmv", "flv", "m4v", "ts", "mpg", "mpeg", "mp3", "flac", "wav", "ogg", "m4a"];
const HIDE_DELAY_MS = 3000;
const DOUBLE_TAP_MS = 300;
const TAP_SLOP_PX = 12; // movement allowed before a press stops counting as a tap
const SWIPE_MIN_PX = 60;
const SWIPE_MAX_MS = 600;

const $ = (id) => document.getElementById(id);
const els = {
  stage: $("stage"),
  empty: $("empty"),
  topbar: $("topbar"),
  controls: $("controls"),
  centerControls: $("center-controls"),
  title: $("title"),
  tracksBtn: $("tracks"),
  tracksPanel: $("tracks-panel"),
  audioList: $("audio-list"),
  subList: $("sub-list"),
  settingsPanel: $("settings-panel"),
  settingsBody: $("settings-body"),
  customize: $("customize"),
  back: $("back"),
  fwd: $("fwd"),
  seek: $("seek"),
  time: $("time"),
  duration: $("duration"),
  play: $("play"),
  mute: $("mute"),
  volume: $("volume"),
  hint: $("seek-hint"),
};

const state = { paused: true, idle: true, seeking: false };
const appWindow = getCurrentWindow();

// ---------- helpers ----------

function formatTime(sec) {
  if (sec == null || !isFinite(sec)) return "0:00";
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function paintRange(input) {
  const max = Number(input.max) || 1;
  input.style.setProperty("--pct", `${(Number(input.value) / max) * 100}%`);
}

// mpv calls are fire-and-forget from the UI; just log failures.
const mpv = (promise) => promise.catch((e) => console.error("mpv:", e));

// ---------- playback actions ----------

async function loadFile(path) {
  await mpv(command("loadfile", [path]));
  await mpv(setProperty("pause", false));
}

async function openFile() {
  const path = await open({
    multiple: false,
    filters: [{ name: "Media", extensions: VIDEO_EXTENSIONS }, { name: "All files", extensions: ["*"] }],
  });
  if (path) loadFile(path);
}

const togglePause = () => mpv(command("cycle", ["pause"]));
const seekBy = (sec) => mpv(command("seek", [sec, "relative"]));

async function toggleFullscreen() {
  await appWindow.setFullscreen(!(await appWindow.isFullscreen()));
}

// ---------- controls visibility ----------

const barsHidden = () => els.controls.classList.contains("hidden");
const modalOpen = () => !!document.querySelector(".modal:not(.hidden)");

function setBarsHidden(hidden) {
  els.topbar.classList.toggle("hidden", hidden);
  els.controls.classList.toggle("hidden", hidden);
  els.centerControls.classList.toggle("hidden", hidden);
  document.querySelectorAll(".custom-section").forEach((s) => s.classList.toggle("hidden", hidden));
  document.body.style.cursor = hidden ? "none" : "";
}

let hideTimer;
function showControls() {
  setBarsHidden(false);
  clearTimeout(hideTimer);
  if (!state.paused && !state.idle && !modalOpen()) {
    hideTimer = setTimeout(() => setBarsHidden(true), HIDE_DELAY_MS);
  }
}

let hintTimer;
function flashHint(text, side) {
  els.hint.textContent = text;
  // Center the hint in the double-tap zone it belongs to.
  const [leftEdge, rightEdge] = settings.tapZones;
  const pos = side === "left" ? leftEdge / 2 : side === "right" ? (1 + rightEdge) / 2 : (leftEdge + rightEdge) / 2;
  els.hint.style.left = `${pos * 100}%`;
  els.hint.classList.add("show");
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => els.hint.classList.remove("show"), 600);
}

// ---------- touch / pointer gestures on the video area ----------
// Single tap: toggle controls. Double tap: left third = back, right third = forward,
// middle = play/pause. Horizontal swipe: right = forward, left = back.
// Works for touch, pen and mouse (double-click / click-drag).

function skip(direction) {
  const step = settings.seekStep * direction;
  seekBy(step);
  flashHint(direction < 0 ? `« ${-step}s` : `${step}s »`, direction < 0 ? "left" : "right");
}

let press = null; // { id, x, y, t } of the pointer currently down on the stage
let lastTap = 0;
let singleTapTimer;

els.stage.addEventListener("pointerdown", (e) => {
  if (!e.isPrimary || e.target.closest("button")) return;
  press = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now() };
  // Keep receiving the pointer even if a swipe ends over one of the bars.
  els.stage.setPointerCapture(e.pointerId);
});

els.stage.addEventListener("pointercancel", () => (press = null));

els.stage.addEventListener("pointerup", (e) => {
  if (!press || e.pointerId !== press.id) return;
  const now = performance.now();
  const dx = e.clientX - press.x;
  const dy = e.clientY - press.y;
  const dt = now - press.t;
  press = null;
  // Swipe: a quick, mostly-horizontal flick.
  if (Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > 2 * Math.abs(dy) && dt <= SWIPE_MAX_MS) {
    clearTimeout(singleTapTimer);
    lastTap = 0;
    skip(Math.sign(dx));
    return;
  }
  // Any other drag is neither a tap nor a swipe.
  if (Math.hypot(dx, dy) > TAP_SLOP_PX) return;

  if (now - lastTap < DOUBLE_TAP_MS) {
    clearTimeout(singleTapTimer);
    lastTap = 0;
    const x = e.clientX / window.innerWidth;
    const [leftEdge, rightEdge] = settings.tapZones;
    if (x < leftEdge) skip(-1);
    else if (x > rightEdge) skip(1);
    else {
      flashHint(state.paused ? "▶" : "❚❚", "center");
      togglePause();
    }
    return;
  }

  lastTap = now;
  singleTapTimer = setTimeout(() => {
    if (barsHidden()) showControls();
    else if (!state.paused) setBarsHidden(true);
  }, DOUBLE_TAP_MS);
});

// Mouse movement reveals controls (touch uses taps instead).
document.addEventListener("pointermove", (e) => {
  if (e.pointerType === "mouse") showControls();
});

// ---------- audio / subtitle picker ----------

function describeTrack(t) {
  const lang = t.lang ? t.lang.toUpperCase() : "";
  const name = t.title || lang || `Track ${t.id}`;
  const meta = [t.title && lang, t.codec, t.type === "audio" && t["demux-channel-count"] && `${t["demux-channel-count"]}ch`, t.default && "default", t.external && "external"]
    .filter(Boolean)
    .join(" · ");
  return { name, meta };
}

function trackItem({ name, meta, selected, onSelect }) {
  const li = document.createElement("li");
  const btn = document.createElement("button");
  btn.className = selected ? "selected" : "";
  btn.innerHTML = `<span class="check">${selected ? "&#10003;" : ""}</span><span class="label"><span class="name"></span><span class="meta"></span></span>`;
  btn.querySelector(".name").textContent = name;
  btn.querySelector(".meta").textContent = meta;
  btn.onclick = onSelect;
  li.append(btn);
  return li;
}

function emptyNote(text) {
  const li = document.createElement("li");
  li.className = "empty-note";
  li.textContent = text;
  return li;
}

async function renderTracks() {
  let tracks = [];
  try {
    // Read as a JSON string: libmpv-wrapper's "node" conversion crashes on track-list.
    tracks = JSON.parse((await getProperty("track-list", "string")) || "[]");
  } catch (e) {
    console.error("mpv: track-list", e);
  }
  const audio = tracks.filter((t) => t.type === "audio");
  const subs = tracks.filter((t) => t.type === "sub");

  // aid/sid reject numeric values via setProperty, so go through the string-based `set` command.
  const select = (prop, value) => async () => {
    await mpv(command("set", [prop, String(value)]));
    renderTracks();
  };

  els.audioList.replaceChildren(
    ...(audio.length
      ? audio.map((t) => trackItem({ ...describeTrack(t), selected: t.selected, onSelect: select("aid", t.id) }))
      : [emptyNote("No audio tracks")]),
  );
  els.subList.replaceChildren(
    trackItem({ name: "Off", meta: "", selected: !subs.some((t) => t.selected), onSelect: select("sid", "no") }),
    ...subs.map((t) => trackItem({ ...describeTrack(t), selected: t.selected, onSelect: select("sid", t.id) })),
  );
}

els.tracksBtn.onclick = async () => {
  await renderTracks();
  openModal(els.tracksPanel);
};

// ---------- settings ----------
// General-tab settings are rows of segmented buttons. All edits in the dialog (any tab,
// including the full-screen editors) go into `draft` and only take effect on Confirm.
// Saved values persist in localStorage and are re-applied to mpv on startup.

const SETTINGS = [
  {
    key: "seekStep",
    label: "Skip step (buttons & double-tap)",
    default: 10,
    options: [[5, "5s"], [10, "10s"], [15, "15s"], [30, "30s"]],
    apply: updateSkipLabels,
  },
  {
    key: "subScale",
    label: "Subtitle size",
    default: 1,
    options: [[0.75, "Small"], [1, "Normal"], [1.4, "Large"], [1.8, "Extra large"]],
    apply: (v) => mpv(command("set", ["sub-scale", String(v)])),
  },
  {
    key: "hwdec",
    label: "Hardware decoding",
    default: "auto-safe",
    options: [["auto-safe", "On"], ["no", "Off"]],
    apply: (v) => mpv(command("set", ["hwdec", v])),
  },
];

const STORAGE_KEY = "touch-player-settings";
// Every button the layout editor can resize and move, and the play/skip buttons, which
// the controlsLayout setting places in the bottom bar or the centered group.
const BUTTON_IDS = ["open", "settings", "tracks", "back", "play", "fwd", "mute", "fullscreen"];
const PLAYBACK_IDS = ["back", "play", "fwd"];
// Placement of a newly created custom section before it's positioned (see placeSection()).
const CUSTOM_SECTION_DEFAULT = { fx: 0.5, fy: 0.5, w: null, h: null };
// Double-tap zone boundaries as fractions of the window width: [left|center, center|right].
const DEFAULT_TAP_ZONES = [1 / 3, 2 / 3];
const DEFAULTS = {
  ...Object.fromEntries(SETTINGS.map((s) => [s.key, s.default])),
  tapZones: DEFAULT_TAP_ZONES,
  controlsLayout: "bar", // "bar": play/skip buttons in the bottom bar; "center": large, mid-screen
  areaScale: { top: 1, bottom: 1, center: 1 }, // size multipliers for the on-screen areas
  // Per-button size multipliers within each area, keyed by button id; a missing
  // entry means 100%. Applied on top of the area's scale.
  buttonScale: { top: {}, bottom: {}, center: {} },
  // Buttons moved freely within their section, keyed by button id: { bx, by } fractions;
  // see positionButtons(). An empty area keeps its normal row layout.
  buttonPos: { top: {}, bottom: {}, center: {} },
  // Where each section sits; see placeSection(). fx/fy: 0 = left/top edge, 0.5 = centered,
  // 1 = right/bottom edge. w / h: fraction of the window width / height, or null to fit
  // the content.
  sections: {
    top: { fx: 0.5, fy: 0, w: 1, h: null },
    bottom: { fx: 0.5, fy: 1, w: 1, h: null },
    center: { fx: 0.5, fy: 0.5, w: null, h: null },
  },
  // Extra sections the user created by dropping a button outside every section, e.g.
  // ["s1", "s2"]. Each has entries in sections / areaScale / buttonScale / buttonPos.
  customSections: [],
  // Buttons moved to a section other than their default one: { buttonId: sectionKey }.
  buttonHome: {},
};
// How to apply settings that aren't rows in the General tab. The layout ones have no
// entry: Confirm re-applies the whole layout after everything else (applyLayout).
const EXTRA_APPLY = {};
// Which settings each tab's "Reset this tab" resets.
const TAB_KEYS = {
  general: SETTINGS.map((s) => s.key),
  customize: ["tapZones", "controlsLayout", "areaScale", "buttonScale", "sections", "buttonPos", "customSections", "buttonHome"],
};

const clone = (obj) => structuredClone(obj);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const settings = clone(DEFAULTS);
try {
  Object.assign(settings, JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? {});
} catch {}
if (!Array.isArray(settings.tapZones) || settings.tapZones.length !== 2) settings.tapZones = DEFAULT_TAP_ZONES;
if (!["bar", "center"].includes(settings.controlsLayout)) settings.controlsLayout = DEFAULTS.controlsLayout;
// Custom sections and button homes: keep only valid entries, and drop custom sections
// that no button lives in any more.
settings.buttonHome = Object.fromEntries(
  Object.entries(settings.buttonHome ?? {}).filter(([id, area]) => BUTTON_IDS.includes(id) && typeof area === "string"),
);
settings.customSections = (Array.isArray(settings.customSections) ? settings.customSections : []).filter(
  (id) => /^s\d+$/.test(id) && Object.values(settings.buttonHome).includes(id),
);
const ALL_AREAS_ON_LOAD = [...Object.keys(DEFAULTS.sections), ...settings.customSections];
for (const [id, area] of Object.entries(settings.buttonHome)) {
  if (!ALL_AREAS_ON_LOAD.includes(area)) delete settings.buttonHome[id];
}
settings.areaScale = Object.fromEntries(ALL_AREAS_ON_LOAD.map((k) => [k, Number(settings.areaScale?.[k]) || 1]));
settings.sections = Object.fromEntries(
  ALL_AREAS_ON_LOAD.map((area) => {
    const d = DEFAULTS.sections[area] ?? CUSTOM_SECTION_DEFAULT;
    const s = settings.sections?.[area] ?? {};
    const frac = (v, fallback) => (typeof v === "number" && v >= 0 && v <= 1 ? v : fallback);
    const size = (v, fallback) => (v === null || (typeof v === "number" && v > 0 && v <= 1) ? v : fallback);
    const base = (v) => (typeof v === "number" && v > 0 && v <= 4 ? v : undefined);
    const out = { fx: frac(s.fx, d.fx), fy: frac(s.fy, d.fy), w: size(s.w, d.w), h: size(s.h, d.h) };
    if (base(s.bw) && base(s.bh)) Object.assign(out, { bw: s.bw, bh: s.bh });
    return [area, out];
  }),
);
settings.buttonPos = Object.fromEntries(
  ALL_AREAS_ON_LOAD.map((area) => [
    area,
    Object.fromEntries(
      Object.entries(settings.buttonPos?.[area] ?? {}).filter(([, p]) =>
        [p?.bx, p?.by].every((v) => typeof v === "number" && v >= 0 && v <= 1),
      ),
    ),
  ]),
);
// Button sizes are { w, h }; older saves stored a single number for both.
settings.buttonScale = Object.fromEntries(
  ALL_AREAS_ON_LOAD.map((area) => [
    area,
    Object.fromEntries(
      Object.entries(settings.buttonScale?.[area] ?? {})
        .map(([id, s]) => [id, typeof s === "number" ? { w: s, h: s } : { w: Number(s?.w) || 1, h: Number(s?.h) || 1 }])
        .filter(([, s]) => s.w > 0 && s.h > 0 && !(s.w === 1 && s.h === 1)),
    ),
  ]),
);

function saveSettings() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {}
}

function updateSkipLabels() {
  els.back.innerHTML = `&#8634; ${settings.seekStep}`;
  els.fwd.innerHTML = `${settings.seekStep} &#8635;`;
}

let draft = clone(settings);
let activeTab = "general";

function renderSettings() {
  renderGeneralTab();
  const [l, r] = draft.tapZones;
  const { top, bottom, center } = draft.areaScale;
  const pct = (s) => `${Math.round(s * 100)}%`;
  const resizedButtons = Object.values(draft.buttonScale).reduce((n, area) => n + Object.keys(area).length, 0);
  $("layout-value").textContent =
    `Playback buttons: ${draft.controlsLayout === "center" ? "Centered" : "In bottom bar"}` +
    (Object.values(draft.areaScale).every((s) => s === 1) ? "" : ` · Sizes: top ${pct(top)}, bottom ${pct(bottom)}, playback ${pct(center)}`) +
    (resizedButtons ? ` · ${resizedButtons} button${resizedButtons === 1 ? "" : "s"} resized` : "") +
    (same(draft.sections, DEFAULTS.sections) ? "" : " · Sections moved or resized") +
    (same(draft.buttonPos, DEFAULTS.buttonPos) && same(draft.buttonHome, DEFAULTS.buttonHome) ? "" : " · Buttons rearranged") +
    (draft.customSections.length ? ` · ${draft.customSections.length} extra section${draft.customSections.length === 1 ? "" : "s"}` : "");
  $("zones-value").textContent =`Current: ${[l, r - l, 1 - r].map((f) => Math.round(f * 100)).join("% / ")}%`;

  const allSame = (a, b, keys = Object.keys(DEFAULTS)) => keys.every((k) => same(a[k], b[k]));
  $("settings-confirm").disabled = allSame(draft, settings);
  $("settings-reset-all").disabled = allSame(draft, DEFAULTS);
  $("settings-reset-tab").disabled = allSame(draft, DEFAULTS, TAB_KEYS[activeTab]);
}

function renderGeneralTab() {
  els.settingsBody.replaceChildren(
    ...SETTINGS.map((def) => {
      const row = document.createElement("section");
      row.className = "setting";
      const h = document.createElement("h3");
      h.textContent = def.label;
      const group = document.createElement("div");
      group.className = "segmented";
      for (const [value, label] of def.options) {
        const btn = document.createElement("button");
        btn.textContent = label;
        btn.classList.toggle("selected", draft[def.key] === value);
        btn.onclick = () => {
          draft[def.key] = value;
          renderSettings();
        };
        group.append(btn);
      }
      row.append(h, group);
      return row;
    }),
  );
}

// Opening always starts a fresh draft, so closing the dialog any other way than
// Confirm (Cancel, ✕, backdrop, Esc) discards pending changes.
$("settings").onclick = () => {
  draft = clone(settings);
  renderSettings();
  openModal(els.settingsPanel);
};

$("settings-cancel").onclick = closeModals;

$("settings-reset-all").onclick = async () => {
  const ok = await askConfirm({
    title: "Reset all settings?",
    message: "Every setting in every tab will go back to its default. Nothing is saved until you press Confirm.",
    action: "Reset all",
  });
  if (!ok) return;
  draft = clone(DEFAULTS);
  renderSettings();
};

$("settings-reset-tab").onclick = async () => {
  const tabName = els.settingsPanel.querySelector(`[data-tab="${activeTab}"]`).textContent;
  const ok = await askConfirm({
    title: `Reset ${tabName} settings?`,
    message: `Settings in the ${tabName} tab will go back to their defaults. Nothing is saved until you press Confirm.`,
    action: "Reset tab",
  });
  if (!ok) return;
  for (const key of TAB_KEYS[activeTab]) draft[key] = clone(DEFAULTS[key]);
  renderSettings();
};

$("settings-confirm").onclick = () => {
  for (const key of Object.keys(DEFAULTS)) {
    if (same(draft[key], settings[key])) continue;
    settings[key] = clone(draft[key]);
    const apply = SETTINGS.find((s) => s.key === key)?.apply ?? EXTRA_APPLY[key];
    apply?.(settings[key]);
  }
  Object.assign(settings, clone(draft));
  // The layout (sections, which buttons they hold, sizes, positions) depends on
  // everything above, so apply it last.
  applyLayout(settings);
  saveSettings();
  closeModals();
};

const tabs = els.settingsPanel.querySelectorAll("[data-tab]");
tabs.forEach((tab) => {
  tab.onclick = () => {
    activeTab = tab.dataset.tab;
    tabs.forEach((t) => t.classList.toggle("active", t === tab));
    els.settingsPanel.querySelectorAll("[data-panel]").forEach((panel) => {
      panel.classList.toggle("hidden", panel.dataset.panel !== tab.dataset.tab);
    });
    renderSettings();
  };
});

// ---------- full-screen editors (opened from the Customize UI tab) ----------
// Each editor is a `.customize` screen with a [data-cancel] button; closing one returns
// to the Settings dialog.

const openEditor = () => document.querySelector(".customize:not(.hidden)");

// Lets a panel be dragged around by any part that isn't a button, kept inside the window.
// Dragging switches it from its CSS-centered position to explicit left/top pixels;
// resetPanelPosition() hands positioning back to the stylesheet.
function makeDraggable(panel) {
  let start = null;
  panel.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button")) return;
    const rect = panel.getBoundingClientRect();
    start = { x: e.clientX, y: e.clientY, left: rect.left, top: rect.top, w: rect.width, h: rect.height };
    Object.assign(panel.style, { left: `${rect.left}px`, top: `${rect.top}px`, bottom: "auto", transform: "none" });
    panel.setPointerCapture(e.pointerId);
    panel.classList.add("dragging");
  });
  panel.addEventListener("pointermove", (e) => {
    if (!start) return;
    const left = Math.min(window.innerWidth - start.w, Math.max(0, start.left + e.clientX - start.x));
    const top = Math.min(window.innerHeight - start.h, Math.max(0, start.top + e.clientY - start.y));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
  });
  const stop = () => {
    start = null;
    panel.classList.remove("dragging");
  };
  panel.addEventListener("pointerup", stop);
  panel.addEventListener("pointercancel", stop);
}

function resetPanelPosition(panel) {
  panel.style.removeProperty("left");
  panel.style.removeProperty("top");
  panel.style.removeProperty("bottom");
  panel.style.removeProperty("transform");
}

document.querySelectorAll(".customize-panel").forEach(makeDraggable);

function showEditor(editor) {
  editor.querySelectorAll(".customize-panel").forEach(resetPanelPosition);
  els.settingsPanel.classList.add("hidden");
  editor.classList.remove("hidden");
  document.body.classList.add("customizing");
}

function closeEditor() {
  document.querySelectorAll(".customize").forEach((ed) => ed.classList.add("hidden"));
  document.body.classList.remove("customizing");
  openModal(els.settingsPanel);
}

// ---------- sections and which buttons they hold ----------
// The top bar, bottom bar and centered playback group are the built-in "sections"; the
// user can also create custom sections by dropping a button outside every section in the
// layout editor. Their width and height are set with the ↔ / ↕ handles there (buttons
// stretch along). A uniform section scale (CSS `zoom`, settings.areaScale) is still
// applied if one was saved earlier, but the editor no longer offers a handle for it.
// Width and position are applied as percentages of the window, which zoom doesn't affect.

const BUTTONS = Object.fromEntries(BUTTON_IDS.map((id) => [id, $(id)]));
// Every movable button carries its id in data-btn too, so preview copies (whose ids are
// stripped) can still be matched to it.
BUTTON_IDS.forEach((id) => (BUTTONS[id].dataset.btn = id));

const BUILTIN_AREAS = {
  top: () => els.topbar,
  bottom: () => els.controls,
  center: () => els.centerControls,
};
const customEls = new Map(); // custom section key -> its live element
const isCustomArea = (area) => !(area in BUILTIN_AREAS);

// The live element of every section, built-in and custom, keyed by section.
function areaElements() {
  return {
    ...Object.fromEntries(Object.entries(BUILTIN_AREAS).map(([k, el]) => [k, el()])),
    ...Object.fromEntries(customEls),
  };
}

// Creates / removes the live custom section elements to match `ids`. (Buttons in a
// removed one are put back by arrangeButtons(), which always runs after this.)
function ensureCustomSections(ids) {
  for (const [id, el] of customEls) {
    if (!ids.includes(id)) {
      el.remove();
      customEls.delete(id);
    }
  }
  for (const id of ids) {
    if (customEls.has(id)) continue;
    const el = document.createElement("div");
    el.className = "bar custom-section";
    el.dataset.area = id;
    els.tracksPanel.before(el); // with the other sections, below the dialogs
    customEls.set(id, el);
  }
}

// Which section a button lives in: a saved override, else its default (the play/skip
// buttons follow the bottom-bar / centered setting).
function defaultHome(id, layout) {
  if (PLAYBACK_IDS.includes(id)) return layout === "center" ? "center" : "bottom";
  return ["open", "settings", "tracks"].includes(id) ? "top" : "bottom";
}
const homeOf = (id, layout, homes) => homes[id] ?? defaultHome(id, layout);

// Puts every button into its section, in a fixed order: each built-in section's own
// buttons in their usual places (around the title, spacer and volume slider), then any
// buttons moved in from elsewhere.
function arrangeButtons(layout, homes) {
  const here = (area, ids) => ids.filter((id) => homeOf(id, layout, homes) === area).map((id) => BUTTONS[id]);
  const movedIn = (area, own) => here(area, BUTTON_IDS.filter((id) => !own.includes(id)));

  els.topbar.append(...here("top", ["open", "settings"]), els.title, ...here("top", ["tracks"]), ...movedIn("top", ["open", "settings", "tracks"]));
  const row = els.controls.querySelector(".button-row");
  const bottomOwn = [...PLAYBACK_IDS, "mute", "fullscreen"];
  row.append(
    ...here("bottom", PLAYBACK_IDS),
    row.querySelector(".spacer"),
    ...here("bottom", ["mute"]),
    els.volume,
    ...here("bottom", ["fullscreen"]),
    ...movedIn("bottom", bottomOwn),
  );
  els.centerControls.append(...here("center", PLAYBACK_IDS), ...movedIn("center", PLAYBACK_IDS));
  for (const [id, el] of customEls) el.append(...here(id, BUTTON_IDS));

  // The centered group hides while no video is loaded (its play/skip buttons would sit
  // on the "Open video" prompt), unless other buttons were moved into it.
  els.centerControls.classList.toggle(
    "keep-visible",
    [...els.centerControls.children].some((b) => !PLAYBACK_IDS.includes(b.id)),
  );
}

function applyAreaScale(scale) {
  for (const [key, el] of Object.entries(areaElements())) el.style.zoom = scale[key] ?? 1;
}

// Button sizes. A button's width follows its section's width and its height follows the
// section's height, relative to the section's default size (the section's "stretch").
// On top of that, each button has its own width and height multipliers
// (buttonScale[area][id] = { w, h }; missing means 1). A button's text and padding scale
// by the smaller of its two factors (via `zoom`), and its box gets an explicit width and
// height for the rest.
const MIN_BUTTON_SCALE = 0.5;
const MAX_BUTTON_SCALE = 4; // in practice limited by the section it has to fit in
const MIN_STRETCH = 0.5; // a section can't be stretched below half its default size

const ownSize = (buttonScale, area, id) => buttonScale[area]?.[id] ?? { w: 1, h: 1 };

function sizeButtons(el, area, buttonScale, sx, sy) {
  const btns = [...el.querySelectorAll("button[data-btn]")];
  btns.forEach((b) => Object.assign(b.style, { zoom: "", width: "", height: "", minWidth: "", position: "", left: "", top: "", margin: "" }));
  el.style.setProperty("--sy", sy); // row min-heights follow the stretch (see styles.css)
  const sectionZoom = Number(el.style.zoom) || 1;
  const natural = btns.map((b) => b.getBoundingClientRect());
  btns.forEach((b, i) => {
    const own = ownSize(buttonScale, area, b.dataset.btn);
    const wf = sx * own.w;
    const hf = sy * own.h;
    const z = Math.min(wf, hf);
    // Explicit lengths are multiplied by the section's and the button's zoom, so divide
    // those back out to get the intended on-screen size.
    Object.assign(b.style, {
      zoom: z,
      minWidth: "0",
      width: `${(natural[i].width * wf) / (sectionZoom * z)}px`,
      height: `${(natural[i].height * hf) / (sectionZoom * z)}px`,
    });
  });
}

const setSectionSize = (el, size) => {
  el.style.width = size.w == null ? "" : `${size.w * 100}%`;
  el.style.height = size.h == null ? "" : `${size.h * 100}%`;
};

// Free button layout. Once a section's buttons have been moved in the layout editor,
// every button in it is absolutely positioned at stored free-space fractions within the
// section's inner area (BUTTON_INSET in from its edges): bx/by 0 = left/top, 0.5 =
// centered, 1 = right/bottom. Until then, or if a button has no stored spot (e.g. after
// the playback buttons moved to another section), the section keeps its row layout.
const BUTTON_INSET = 8;
const sectionButtons = (el) => [...el.querySelectorAll("button[data-btn]")];
const isFreeLayout = (el, area, buttonPos) => {
  const btns = sectionButtons(el);
  return btns.length > 0 && btns.every((b) => buttonPos?.[area]?.[b.dataset.btn]);
};
const innerRect = (sr) => ({
  left: sr.left + BUTTON_INSET,
  top: sr.top + BUTTON_INSET,
  width: sr.width - 2 * BUTTON_INSET,
  height: sr.height - 2 * BUTTON_INSET,
});
const freeFrac = (offset, free) => (free > 0 ? clamp(offset / free, 0, 1) : 0.5);

function positionButtons(el, area, buttonPos) {
  if (!isFreeLayout(el, area, buttonPos)) return;
  const btns = sectionButtons(el);
  btns.forEach((b) => Object.assign(b.style, { position: "absolute", margin: "0", left: "0", top: "0" }));
  const sr = el.getBoundingClientRect();
  const inner = innerRect(sr);
  btns.forEach((b) => {
    const r = b.getBoundingClientRect();
    const p = buttonPos[area][b.dataset.btn];
    const left = BUTTON_INSET + p.bx * Math.max(0, inner.width - r.width);
    const top = BUTTON_INSET + p.by * Math.max(0, inner.height - r.height);
    // Percentages of the section, which zoom doesn't affect.
    b.style.left = `${(left / sr.width) * 100}%`;
    b.style.top = `${(top / sr.height) * 100}%`;
  });
}

// Placement. `fx`/`fy` position a section within the free space on each axis
// (0 = left/top edge, 0.5 = centered, 1 = right/bottom edge), so a section at an edge,
// corner or the center stays there when its size or the window size changes. `w` / `h`
// are the width / height as fractions of the window's, or null to fit the content.
// `bw` / `bh` (optional) are the section's base size, the size at which its buttons are
// unstretched. Without them the base is measured: the section at its default size with
// its buttons in one row, which only makes sense until its buttons are rearranged, so
// the layout editor stores a base from then on (see freezeButtonLayout()).
function placeSection(el, area, pos, buttonScale, buttonPos) {
  Object.assign(el.style, { right: "auto", bottom: "auto", transform: "none", left: "0", top: "0" });
  setSectionSize(el, DEFAULTS.sections[area] ?? CUSTOM_SECTION_DEFAULT);
  sizeButtons(el, area, {}, 1, 1);
  const ref = el.getBoundingClientRect();
  if (!ref.width) return; // not displayed (e.g. empty playback group); placed when shown
  const baseW = pos.bw != null ? pos.bw * innerWidth : ref.width;
  const baseH = pos.bh != null ? pos.bh * innerHeight : ref.height;
  const sx = pos.w == null ? 1 : Math.max(MIN_STRETCH, (pos.w * innerWidth) / baseW);
  const sy = pos.h == null ? 1 : Math.max(MIN_STRETCH, (pos.h * innerHeight) / baseH);
  el.__stretch = { sx, sy }; // read by the layout editor when it grows a section
  sizeButtons(el, area, buttonScale, sx, sy);
  setSectionSize(el, pos);
  positionButtons(el, area, buttonPos);
  const r = el.getBoundingClientRect();
  el.style.left = `${((pos.fx * Math.max(0, innerWidth - r.width)) / innerWidth) * 100}%`;
  el.style.top = `${((pos.fy * Math.max(0, innerHeight - r.height)) / innerHeight) * 100}%`;
}

function applySections(sections, buttonScale, buttonPos, root = null) {
  for (const [area, el] of Object.entries(root ?? areaElements())) {
    placeSection(el, area, sections[area] ?? CUSTOM_SECTION_DEFAULT, buttonScale, buttonPos);
  }
}

// Applies a whole layout configuration (the settings, or the editor's working copy) to
// the live sections: which sections exist, which buttons they hold, then sizes and spots.
function applyLayout(cfg) {
  ensureCustomSections(cfg.customSections);
  arrangeButtons(cfg.controlsLayout, cfg.buttonHome);
  applyAreaScale(cfg.areaScale);
  applySections(cfg.sections, cfg.buttonScale, cfg.buttonPos);
}

// ---------- layout customizer ----------
// Shows copies of the live sections in place. The toolbar's layout toggle is previewed by
// temporarily applying it to the (hidden) real controls and re-cloning; closing the
// editor restores the saved layout.
//   - Drag a section to move it. It snaps to the screen's corners, edge midpoints and
//     center, and can't be moved onto another section.
//   - Tap a section to show its handles: ⤡ scales it, ↔ on either side changes its width.
//   - Tap a button to select it and resize just that button.
// All of it changes only the preview copies until Save puts it in the settings draft.

const SNAP_PX = 36; // how close a section must get to a snap point to snap
const TAP_SLOP_PREVIEW = 8; // movement before a press on a section becomes a move

let layoutChoice = DEFAULTS.controlsLayout;
let scaleChoice = clone(DEFAULTS.areaScale);
let buttonChoice = clone(DEFAULTS.buttonScale);
let sectionChoice = clone(DEFAULTS.sections);
let posChoice = clone(DEFAULTS.buttonPos);
let customChoice = clone(DEFAULTS.customSections);
let homeChoice = clone(DEFAULTS.buttonHome);
let activeArea = null; // section whose handles are shown
let selectedButton = null; // { area, id } of the button being resized
let previewEls = {}; // area key -> its preview copy

function renderLayoutPreview() {
  // Arrange the (hidden) live sections like the working copy, then clone them.
  ensureCustomSections(customChoice);
  arrangeButtons(layoutChoice, homeChoice);
  previewEls = {};
  for (const [key, el] of Object.entries(areaElements())) {
    const copy = el.cloneNode(true);
    copy.removeAttribute("id");
    copy.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
    // Copies have no handlers, but keep sliders from being dragged and buttons from
    // being tabbed to as if they worked.
    copy.querySelectorAll("input").forEach((n) => (n.inert = true));
    copy.querySelectorAll("button").forEach((n) => (n.tabIndex = -1));
    copy.classList.remove("hidden");
    copy.dataset.area = key;
    copy.style.zoom = scaleChoice[key] ?? 1;
    previewEls[key] = copy;
  }
  $("customize-preview").replaceChildren(...Object.values(previewEls));
  applySections(sectionChoice, buttonChoice, posChoice, previewEls); // after insertion, so sizes can be measured
  els.customize.querySelectorAll("[data-layout]").forEach((btn) => {
    btn.classList.toggle("selected", btn.dataset.layout === layoutChoice);
  });
  positionHandles();
}

const previewButton = (sel) => sel && previewEls[sel.area]?.querySelector(`button[data-btn="${sel.id}"]`);
const shownRect = (el) => {
  const r = el?.getBoundingClientRect();
  return r && r.width > 0 && r.height > 0 ? r : null;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const intersects = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

function overlapsOthers(area, rect) {
  return Object.entries(previewEls).some(([key, el]) => {
    if (key === area) return false;
    const other = shownRect(el);
    return other && intersects(rect, other);
  });
}

// ----- handles -----

const handleEl = (name) => els.customize.querySelector(`.resize-handle[data-handle="${name}"]`);
const leftHandle = handleEl("left");
const rightHandle = handleEl("right");
const topHandle = handleEl("top");
const bottomHandle = handleEl("bottom");
const buttonHandle = handleEl("button");
const buttonWidthHandle = handleEl("button-w");
const buttonHeightHandle = handleEl("button-h");
const ALL_HANDLES = [leftHandle, rightHandle, topHandle, bottomHandle, buttonHandle, buttonWidthHandle, buttonHeightHandle];

// Handles sit on a section's edges but are kept inside the window so they stay usable
// when the section is against a screen edge.
function putHandle(handle, x, y) {
  handle.classList.remove("hidden");
  handle.style.left = `${clamp(x, 28, innerWidth - 28)}px`;
  handle.style.top = `${clamp(y, 20, innerHeight - 20)}px`;
}

function positionHandles() {
  els.customize.querySelectorAll(".selected-btn, .active-section").forEach((n) => {
    n.classList.remove("selected-btn", "active-section");
  });
  ALL_HANDLES.forEach((h) => h.classList.add("hidden"));

  const rect = activeArea && shownRect(previewEls[activeArea]);
  if (rect) {
    previewEls[activeArea].classList.add("active-section");
    putHandle(leftHandle, rect.left, rect.top + rect.height / 2);
    putHandle(rightHandle, rect.right, rect.top + rect.height / 2);
    putHandle(topHandle, rect.left + rect.width / 2, rect.top);
    putHandle(bottomHandle, rect.left + rect.width / 2, rect.bottom);
  }

  const btn = previewButton(selectedButton);
  if (btn) {
    btn.classList.add("selected-btn");
    const r = btn.getBoundingClientRect();
    const own = ownSize(buttonChoice, selectedButton.area, selectedButton.id);
    const pct = (f) => Math.round(f * 100);
    putHandle(buttonHandle, r.right, r.bottom);
    buttonHandle.textContent = own.w === own.h ? `⤡ ${pct(own.w)}%` : `⤡ ${pct(own.w)}×${pct(own.h)}%`;
    putHandle(buttonWidthHandle, r.right, r.top + r.height / 2);
    putHandle(buttonHeightHandle, r.left + r.width / 2, r.bottom);
  }
}

// Wires a handle: `begin` returns drag state (or null to ignore), `move` gets it plus the
// pointer position.
function dragHandle(handle, begin, move) {
  let state = null;
  handle.addEventListener("pointerdown", (e) => {
    state = begin(e);
    if (!state) return;
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("dragging");
  });
  handle.addEventListener("pointermove", (e) => {
    if (state) move(state, e.clientX, e.clientY);
  });
  const stop = () => {
    state = null;
    handle.classList.remove("dragging");
  };
  handle.addEventListener("pointerup", stop);
  handle.addEventListener("pointercancel", stop);
}

// ↔ on the left/right edges and ↕ on the top/bottom edges: change the width or height,
// keeping the opposite edge where it is. The section's buttons stretch along with it.
// A section can't be smaller than MIN_STRETCH of its default size or than its content,
// bigger than the window, or overlap another section.
const AXES = {
  x: { size: "w", frac: "fx", start: "left", end: "right", extent: "width", view: () => innerWidth },
  y: { size: "h", frac: "fy", start: "top", end: "bottom", extent: "height", view: () => innerHeight },
};

function dragSize(handle, axis, side) {
  const a = AXES[axis];
  const pointer = (e) => (axis === "x" ? e.clientX : e.clientY);
  dragHandle(
    handle,
    (e) => {
      const r = activeArea && shownRect(previewEls[activeArea]);
      return r && { area: activeArea, p: pointer(e), lo: r[a.start], hi: r[a.end] };
    },
    (s, x, y) => {
      const el = previewEls[s.area];
      const prev = { ...sectionChoice[s.area] };
      const view = a.view();
      const d = (axis === "x" ? x : y) - s.p;
      const lo = side === a.start ? clamp(s.lo + d, 0, s.hi) : s.lo;
      const hi = side === a.end ? clamp(s.hi + d, s.lo, view) : s.hi;
      // Apply the requested size, then read back the real one (content may need more).
      const pos = { ...prev, [a.size]: (hi - lo) / view };
      placeSection(el, s.area, pos, buttonChoice, posChoice);
      const size = el.getBoundingClientRect()[a.extent];
      const newLo = side === a.start ? Math.max(0, hi - size) : lo;
      const free = view - size;
      pos[a.size] = Math.min(1, size / view);
      pos[a.frac] = free > 0 ? clamp(newLo / free, 0, 1) : 0.5;
      placeSection(el, s.area, pos, buttonChoice, posChoice);
      if (overlapsOthers(s.area, el.getBoundingClientRect())) placeSection(el, s.area, prev, buttonChoice, posChoice);
      else sectionChoice[s.area] = pos;
      positionHandles();
    },
  );
}
dragSize(leftHandle, "x", "left");
dragSize(rightHandle, "x", "right");
dragSize(topHandle, "y", "top");
dragSize(bottomHandle, "y", "bottom");

// ⤡ / ↔ / ↕ on the selected button: change its own size (both ways, width only or height
// only). A change only sticks if the button still fits: the section keeps exactly the
// same outline. Otherwise it backs off, 5% at a time, toward the last size that fit.
const round5 = (v) => Math.round(v * 20) / 20;
const sameRect = (a, b) => ["left", "top", "width", "height"].every((k) => Math.abs(a[k] - b[k]) < 1);

function setOwnSize(area, id, own) {
  const sizes = buttonChoice[area];
  if (own.w === 1 && own.h === 1) delete sizes[id];
  else sizes[id] = { ...own };
}

function dragButton(handle, mode) {
  dragHandle(
    handle,
    (e) => {
      const btn = previewButton(selectedButton);
      if (!btn) return null;
      const { area, id } = selectedButton;
      const el = previewEls[area];
      // Switch the section to free layout (fixing its size, and keeping every button where
      // it is), so the button can grow from a fixed top-left corner: only the edge with
      // the handle moves, instead of a row re-centering it or a free-space spot shifting it.
      freezeButtonLayout(area);
      const r = btn.getBoundingClientRect();
      return { area, id, x: e.clientX, y: e.clientY, left: r.left, top: r.top, w: r.width, h: r.height, section: el.getBoundingClientRect() };
    },
    (s, x, y) => {
      const el = previewEls[s.area];
      const prev = { ...ownSize(buttonChoice, s.area, s.id) };
      const start = s.own ?? (s.own = prev);
      // ↔ moves the right edge, ↕ the bottom edge, ⤡ the bottom-right corner (scaling with
      // its distance from the fixed top-left corner).
      const corner = Math.hypot(x - s.left, y - s.top) / Math.hypot(s.x - s.left, s.y - s.top);
      const rw = mode === "both" ? corner : mode === "w" ? (s.w + x - s.x) / s.w : 1;
      const rh = mode === "both" ? corner : mode === "h" ? (s.h + y - s.y) / s.h : 1;
      const target = {
        w: round5(clamp(start.w * rw, MIN_BUTTON_SCALE, MAX_BUTTON_SCALE)),
        h: round5(clamp(start.h * rh, MIN_BUTTON_SCALE, MAX_BUTTON_SCALE)),
      };
      // Fits = the button kept its top-left corner, the section kept its outline AND no
      // button sticks out of it (a section with a fixed size doesn't grow, its content
      // would just overflow) or overlaps another.
      const fits = (own) => {
        setOwnSize(s.area, s.id, own);
        placeSection(el, s.area, sectionChoice[s.area], buttonChoice, posChoice);
        // Re-pin the button's spot so its top-left corner stays where it started.
        const inner = innerRect(el.getBoundingClientRect());
        const b = previewButton({ area: s.area, id: s.id }).getBoundingClientRect();
        posChoice[s.area][s.id] = {
          bx: freeFrac(s.left - inner.left, inner.width - b.width),
          by: freeFrac(s.top - inner.top, inner.height - b.height),
        };
        placeSection(el, s.area, sectionChoice[s.area], buttonChoice, posChoice);
        const pinned = previewButton({ area: s.area, id: s.id }).getBoundingClientRect();
        if (Math.abs(pinned.left - s.left) >= 1 || Math.abs(pinned.top - s.top) >= 1) return false;
        const sr = el.getBoundingClientRect();
        const rects = sectionButtons(el).map((b) => b.getBoundingClientRect());
        const inside = rects.every((r) => r.left >= sr.left - 1 && r.top >= sr.top - 1 && r.right <= sr.right + 1 && r.bottom <= sr.bottom + 1);
        // Freely placed buttons could also grow into each other.
        const apart = rects.every((a, i) => rects.every((b, j) => j <= i || !intersects(a, b)));
        return inside && apart && sameRect(sr, s.section);
      };
      let own = target;
      while (!fits(own)) {
        if (own.w === prev.w && own.h === prev.h) break;
        own = {
          w: own.w === prev.w ? own.w : round5(own.w + (prev.w > own.w ? 0.05 : -0.05)),
          h: own.h === prev.h ? own.h : round5(own.h + (prev.h > own.h ? 0.05 : -0.05)),
        };
      }
      positionHandles();
    },
  );
}
dragButton(buttonHandle, "both");
dragButton(buttonWidthHandle, "w");
dragButton(buttonHeightHandle, "h");

// ----- moving sections and snapping -----

// The 9 snap points: corners, edge midpoints and center, as free-space fractions.
const SNAP_ANCHORS = [0, 0.5, 1].flatMap((ax) => [0, 0.5, 1].map((ay) => ({ ax, ay })));
const snapDots = SNAP_ANCHORS.map(() => {
  const dot = document.createElement("div");
  dot.className = "snap-dot";
  $("snap-points").append(dot);
  return dot;
});

// A section (or button) snapped to anchor (ax, ay) has its own matching point (e.g. its
// top-right corner, or its center) on its frame's, so that's where each dot is drawn. The
// frame is the window for sections and the section's inner area for buttons.
function showSnapPoints(show, active = null, frame = { left: 0, top: 0, width: innerWidth, height: innerHeight }) {
  $("snap-points").classList.toggle("hidden", !show);
  SNAP_ANCHORS.forEach(({ ax, ay }, i) => {
    snapDots[i].style.left = `${clamp(frame.left + ax * frame.width, 10, innerWidth - 10)}px`;
    snapDots[i].style.top = `${clamp(frame.top + ay * frame.height, 10, innerHeight - 10)}px`;
    snapDots[i].classList.toggle("on", !!active && active.ax === ax && active.ay === ay);
  });
  if (!show) showGuides({});
}

// Alignment guides: a vertical line at x and/or a horizontal line at y, spanning `span`.
function showGuides({ x = null, y = null, span = null }) {
  const gx = $("guide-x");
  const gy = $("guide-y");
  gx.classList.toggle("hidden", x == null);
  gy.classList.toggle("hidden", y == null);
  if (x != null) Object.assign(gx.style, { left: `${x}px`, top: `${span.top}px`, height: `${span.height}px` });
  if (y != null) Object.assign(gy.style, { top: `${y}px`, left: `${span.left}px`, width: `${span.width}px` });
}

// ----- moving buttons within a section -----

const BUTTON_SNAP_PX = 20; // distance to one of the section's 9 points to snap to it
const EDGE_SNAP_PX = 8; // distance between two buttons' edges to line them up

// Switches a section to free button layout, keeping every button exactly where it is now.
// The section's size is fixed first, since absolutely placed buttons no longer give a
// content-fit section its size, and so is its base size (see placeSection()): from here
// on its buttons can be stacked any way, so a one-row measurement no longer applies.
function fixSectionSize(area) {
  const el = previewEls[area];
  const pos = sectionChoice[area];
  const sr = el.getBoundingClientRect();
  if (pos.w == null) pos.w = sr.width / innerWidth;
  if (pos.h == null) pos.h = sr.height / innerHeight;
  if (pos.bw == null || pos.bh == null) {
    const { sx, sy } = el.__stretch ?? { sx: 1, sy: 1 };
    pos.bw = pos.w / sx;
    pos.bh = pos.h / sy;
  }
  placeSection(el, area, pos, buttonChoice, posChoice);
}

function freezeButtonLayout(area) {
  const el = previewEls[area];
  const pos = sectionChoice[area];
  fixSectionSize(area);
  if (isFreeLayout(el, area, posChoice)) return;
  const inner = innerRect(el.getBoundingClientRect());
  posChoice[area] = {};
  for (const b of sectionButtons(el)) {
    const r = b.getBoundingClientRect();
    posChoice[area][b.dataset.btn] = {
      bx: freeFrac(r.left - inner.left, inner.width - r.width),
      by: freeFrac(r.top - inner.top, inner.height - r.height),
    };
  }
  placeSection(el, area, pos, buttonChoice, posChoice);
}

// The edge of a [pos, pos + size] span closest to any of `edges` (within EDGE_SNAP_PX):
// returns the shift that lines them up and where the line is, or null.
function alignEdge(pos, size, edges) {
  let best = null;
  for (const mine of [pos, pos + size]) {
    for (const e of edges) {
      const d = e - mine;
      if (Math.abs(d) < EDGE_SNAP_PX && (!best || Math.abs(d) < Math.abs(best.shift))) best = { shift: d, at: e };
    }
  }
  return best;
}

// Moves a button toward (left, top) in window pixels, inside its section's inner area:
// snaps to the section's 9 points if close, otherwise lines its edges up with other
// buttons' edges per axis; if the spot overlaps another button, slides along just one
// axis, or stays put.
function moveButton(area, id, left, top) {
  const el = previewEls[area];
  const btn = previewButton({ area, id });
  const sr = el.getBoundingClientRect();
  const inner = innerRect(sr);
  const cur = btn.getBoundingClientRect();
  const { width: w, height: h } = cur;
  const freeX = Math.max(0, inner.width - w);
  const freeY = Math.max(0, inner.height - h);
  const clampX = (v) => clamp(v, inner.left, inner.left + freeX);
  const clampY = (v) => clamp(v, inner.top, inner.top + freeY);
  left = clampX(left);
  top = clampY(top);
  const others = sectionButtons(el)
    .filter((b) => b !== btn)
    .map((b) => b.getBoundingClientRect());

  let snap = null;
  for (const a of SNAP_ANCHORS) {
    const d = Math.hypot(left - (inner.left + a.ax * freeX), top - (inner.top + a.ay * freeY));
    if (d < BUTTON_SNAP_PX && (!snap || d < snap.d)) snap = { ...a, d };
  }
  const guides = { span: sr };
  if (snap) {
    left = inner.left + snap.ax * freeX;
    top = inner.top + snap.ay * freeY;
  } else {
    const ax = alignEdge(left, w, others.flatMap((o) => [o.left, o.right]));
    const ay = alignEdge(top, h, others.flatMap((o) => [o.top, o.bottom]));
    if (ax) {
      left = clampX(left + ax.shift);
      guides.x = ax.at;
    }
    if (ay) {
      top = clampY(top + ay.shift);
      guides.y = ay.at;
    }
  }

  const free = (c) => !others.some((o) => intersects({ left: c.left, top: c.top, right: c.left + w, bottom: c.top + h }, o));
  const spot = [
    { left, top },
    { left, top: cur.top },
    { left: cur.left, top },
  ].find(free);
  const snapped = spot && spot.left === left && spot.top === top;
  showSnapPoints(true, snapped ? snap : null, inner);
  showGuides(snapped ? guides : {});
  if (!spot) return;

  posChoice[area][id] = {
    bx: snapped && snap ? snap.ax : freeFrac(spot.left - inner.left, freeX),
    by: snapped && snap ? snap.ay : freeFrac(spot.top - inner.top, freeY),
  };
  placeSection(el, area, sectionChoice[area], buttonChoice, posChoice);
  positionHandles();
}

// Moves a section toward (left, top) in window pixels: snaps if near a snap point; if
// the spot overlaps another section, slides along just one axis, or stays put.
function moveSection(area, w, h, left, top) {
  const freeW = Math.max(0, innerWidth - w);
  const freeH = Math.max(0, innerHeight - h);
  left = clamp(left, 0, freeW);
  top = clamp(top, 0, freeH);

  let snap = null;
  for (const a of SNAP_ANCHORS) {
    const d = Math.hypot(left - a.ax * freeW, top - a.ay * freeH);
    if (d < SNAP_PX && (!snap || d < snap.d)) snap = { ...a, d };
  }

  const cur = previewEls[area].getBoundingClientRect();
  const candidates = [
    ...(snap ? [{ left: snap.ax * freeW, top: snap.ay * freeH, snap }] : []),
    { left, top },
    { left, top: cur.top },
    { left: cur.left, top },
  ];
  const spot = candidates.find((c) => !overlapsOthers(area, { left: c.left, top: c.top, right: c.left + w, bottom: c.top + h }));
  showSnapPoints(true, spot?.snap);
  if (!spot) return;

  const pos = sectionChoice[area];
  pos.fx = spot.snap ? spot.snap.ax : freeW > 0 ? spot.left / freeW : 0.5;
  pos.fy = spot.snap ? spot.snap.ay : freeH > 0 ? spot.top / freeH : 0.5;
  placeSection(previewEls[area], area, pos, buttonChoice, posChoice);
  positionHandles();
}

// ----- moving buttons between sections -----

// The section under a window point, if any.
function sectionAt(x, y) {
  return (
    Object.keys(previewEls).find((k) => {
      const r = shownRect(previewEls[k]);
      return r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    }) ?? null
  );
}

// True if no two sections overlap and every section's buttons are inside it and apart.
function layoutValid() {
  const secs = Object.values(previewEls).map(shownRect).filter(Boolean);
  if (secs.some((a, i) => secs.some((b, j) => j > i && intersects(a, b)))) return false;
  return Object.values(previewEls).every((el) => {
    const sr = el.getBoundingClientRect();
    const bs = sectionButtons(el).map((b) => b.getBoundingClientRect());
    const inside = bs.every((r) => r.left >= sr.left - 1 && r.top >= sr.top - 1 && r.right <= sr.right + 1 && r.bottom <= sr.bottom + 1);
    return inside && bs.every((a, i) => bs.every((b, j) => j <= i || !intersects(a, b)));
  });
}

function removeCustomSection(area) {
  customChoice = customChoice.filter((k) => k !== area);
  delete sectionChoice[area];
  delete buttonChoice[area];
  delete posChoice[area];
  delete scaleChoice[area];
}

const ATTACH_PX = 24; // a button dropped this close to a section joins it
const asBox = (r) => ({ left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height });

// Where a lifted button would go if dropped with its corner at `rect` and the pointer at
// (x, y): the section under the pointer, else the nearest section the button touches or
// nearly touches (so dropping just beside or below a section adds to it), else none.
function dropTarget(x, y, rect) {
  const under = sectionAt(x, y);
  if (under) return under;
  const box = asBox(rect);
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  let best = null;
  for (const [k, el] of Object.entries(previewEls)) {
    const r = shownRect(el);
    if (!r) continue;
    const near = { left: r.left - ATTACH_PX, top: r.top - ATTACH_PX, right: r.right + ATTACH_PX, bottom: r.bottom + ATTACH_PX };
    if (!intersects(box, near)) continue;
    const d = Math.hypot(cx - (r.left + r.width / 2), cy - (r.top + r.height / 2));
    if (!best || d < best.d) best = { k, d };
  }
  return best?.k ?? null;
}

// Settles a dropped button's rect among a section's other buttons (window boxes): if it
// covers any, it goes just below the lowest one it covers (so buttons stack); then its
// edges line up with nearby buttons' edges, unless that would make it overlap again.
function landRect(rect, others) {
  const r = { ...rect };
  for (let i = 0; i <= others.length; i++) {
    const hits = others.filter((o) => intersects(asBox(r), o));
    if (!hits.length) break;
    r.top = Math.max(...hits.map((o) => o.bottom)) + BUTTON_INSET;
  }
  const clear = (c) => !others.some((o) => intersects(asBox(c), o));
  const ax = alignEdge(r.left, r.width, others.flatMap((o) => [o.left, o.right]));
  if (ax && clear({ ...r, left: r.left + ax.shift })) r.left += ax.shift;
  const ay = alignEdge(r.top, r.height, others.flatMap((o) => [o.top, o.bottom]));
  if (ay && clear({ ...r, top: r.top + ay.shift })) r.top += ay.shift;
  return r;
}

// Grows a (free-layout) section just enough to hold every button at its spot in `spots`
// (button id -> window rect), in any direction, and stores those spots. Its base size
// grows by the same amount, so its buttons keep their size.
function fitSection(area, spots) {
  const el = previewEls[area];
  const pos = sectionChoice[area];
  const sr = el.getBoundingClientRect();
  let L = sr.left;
  let T = sr.top;
  let R = sr.right;
  let B = sr.bottom;
  for (const r of Object.values(spots)) {
    L = Math.min(L, r.left - BUTTON_INSET);
    T = Math.min(T, r.top - BUTTON_INSET);
    R = Math.max(R, r.left + r.width + BUTTON_INSET);
    B = Math.max(B, r.top + r.height + BUTTON_INSET);
  }
  [L, T, R, B] = [Math.max(0, L), Math.max(0, T), Math.min(innerWidth, R), Math.min(innerHeight, B)];
  const W = R - L;
  const H = B - T;
  const { sx, sy } = el.__stretch ?? { sx: 1, sy: 1 };
  Object.assign(pos, {
    w: W / innerWidth,
    h: H / innerHeight,
    bw: W / innerWidth / sx,
    bh: H / innerHeight / sy,
    fx: freeFrac(L, innerWidth - W),
    fy: freeFrac(T, innerHeight - H),
  });
  placeSection(el, area, pos, buttonChoice, posChoice);
  const inner = innerRect(el.getBoundingClientRect());
  for (const [bid, r] of Object.entries(spots)) {
    posChoice[area][bid] = {
      bx: freeFrac(r.left - inner.left, inner.width - r.width),
      by: freeFrac(r.top - inner.top, inner.height - r.height),
    };
  }
  placeSection(el, area, pos, buttonChoice, posChoice);
}

// Moves button `id` from section `from` into section `to`, dropped with its top-left
// corner at (left, top) in window pixels; `to` may be `from` itself (dropped just
// outside it, to grow it), or null for a new section around the button (placed there,
// snapping like any section). In an existing section the button lands where it was
// dropped, in 2D (see landRect), and the section grows to hold it (see fitSection). An
// emptied custom section goes away. If the result would overlap anything, everything is
// put back. Returns whether it stuck.
function transferButton(id, from, to, left, top) {
  const saved = clone({ customChoice, homeChoice, sectionChoice, buttonChoice, posChoice, scaleChoice });
  const wasValid = layoutValid();

  const created = !to;
  if (created) {
    let n = 1;
    while (customChoice.includes(`s${n}`)) n++;
    to = `s${n}`;
    customChoice.push(to);
    sectionChoice[to] = { ...CUSTOM_SECTION_DEFAULT };
    buttonChoice[to] = {};
    posChoice[to] = {};
    scaleChoice[to] = 1;
  } else {
    // Keep the target's buttons exactly where they are while this one joins.
    freezeButtonLayout(to);
  }
  if (to !== from) {
    if (to === defaultHome(id, layoutChoice)) delete homeChoice[id];
    else homeChoice[id] = to;
    // The button keeps its own size adjustment; its old spot doesn't apply any more.
    const own = buttonChoice[from]?.[id];
    delete buttonChoice[from]?.[id];
    if (own) buttonChoice[to][id] = own;
    delete posChoice[from]?.[id];
    if (isCustomArea(from) && !BUTTON_IDS.some((b) => homeOf(b, layoutChoice, homeChoice) === from)) {
      removeCustomSection(from);
    }
  }
  if (!created) posChoice[to][id] = { bx: 0, by: 0 }; // placeholder until it's landed

  renderLayoutPreview();
  if (created) {
    const r = previewEls[to].getBoundingClientRect();
    moveSection(to, r.width, r.height, left - BUTTON_INSET, top - BUTTON_INSET);
    showSnapPoints(false);
  } else {
    const el = previewEls[to];
    const spots = {};
    for (const b of sectionButtons(el)) {
      if (b.dataset.btn !== id) spots[b.dataset.btn] = b.getBoundingClientRect();
    }
    // Its size in this section (it may be stretched differently here), at the drop spot.
    const size = previewButton({ area: to, id }).getBoundingClientRect();
    spots[id] = landRect({ left, top, width: size.width, height: size.height }, Object.values(spots).map((r) => asBox(r)));
    fitSection(to, spots);
  }

  if (wasValid && !layoutValid()) {
    ({ customChoice, homeChoice, sectionChoice, buttonChoice, posChoice, scaleChoice } = saved);
    renderLayoutPreview();
    return false;
  }
  activeArea = to;
  selectedButton = { area: to, id };
  positionHandles();
  return true;
}

// A press on a section moves it once the pointer travels a little, except a press on the
// already-selected button, which moves that button: within its section while the pointer
// stays inside it; once the pointer leaves, the button lifts out as a floating copy that
// can be dropped into another section, or outside every section to make a new one.
// A press that's just a tap makes the section active and selects the tapped button.
{
  let press = null;
  const preview = $("customize-preview");

  function startLift(p) {
    const btn = previewButton({ area: p.area, id: p.button });
    const r = btn.getBoundingClientRect();
    const ghost = btn.cloneNode(true);
    ghost.classList.remove("selected-btn");
    ghost.classList.add("drag-ghost");
    Object.assign(ghost.style, { position: "fixed", margin: "0", visibility: "" });
    // The copy keeps the button's own zoom-based sizing, so zoom it like the section did
    // and convert the window position to its zoomed units.
    p.ghostZoom = (Number(btn.style.zoom) || 1) * (Number(previewEls[p.area].style.zoom) || 1);
    ghost.style.zoom = p.ghostZoom;
    els.customize.append(ghost);
    btn.style.visibility = "hidden";
    p.ghost = ghost;
    // Keep the spot on the button where it was grabbed under the pointer (measured when
    // the drag began; the button may have moved within its section since).
    p.grab = { dx: p.x - p.btnLeft, dy: p.y - p.btnTop };
    p.size = { width: r.width, height: r.height };
  }

  function moveLift(p, x, y) {
    const left = x - p.grab.dx;
    const top = y - p.grab.dy;
    Object.assign(p.ghost.style, { left: `${left / p.ghostZoom}px`, top: `${top / p.ghostZoom}px` });
    // Highlight where it would go: another section, or its own one when dropped just
    // outside it (which grows it). Inside its own section it's an ordinary move.
    const target = dropTarget(x, y, { left, top, ...p.size });
    const ordinaryMove = target === p.area && sectionAt(x, y) === p.area;
    Object.entries(previewEls).forEach(([k, el]) => el.classList.toggle("drop-target", k === target && !ordinaryMove));
    p.ghost.classList.toggle("new-section", !target);
  }

  preview.addEventListener("pointerdown", (e) => {
    const area = Object.keys(previewEls).find((k) => previewEls[k].contains(e.target));
    if (!area) return;
    const r = previewEls[area].getBoundingClientRect();
    const btn = e.target.closest("button[data-btn]");
    const onSelected = btn && selectedButton?.area === area && selectedButton.id === btn.dataset.btn;
    press = {
      area,
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      left: r.left,
      top: r.top,
      w: r.width,
      h: r.height,
      target: e.target,
      button: onSelected ? btn.dataset.btn : null,
      moved: false,
    };
    previewEls[area].setPointerCapture(e.pointerId);
  });
  preview.addEventListener("pointermove", (e) => {
    if (!press || e.pointerId !== press.id) return;
    const dx = e.clientX - press.x;
    const dy = e.clientY - press.y;
    if (!press.moved && Math.hypot(dx, dy) < TAP_SLOP_PREVIEW) return;
    if (!press.moved) {
      press.moved = true;
      activeArea = press.area;
      if (press.button) {
        freezeButtonLayout(press.area);
        const r = previewButton({ area: press.area, id: press.button }).getBoundingClientRect();
        press.btnLeft = r.left;
        press.btnTop = r.top;
      } else previewEls[press.area].classList.add("moving");
    }
    if (!press.button) {
      moveSection(press.area, press.w, press.h, press.left + dx, press.top + dy);
      return;
    }
    if (!press.ghost && sectionAt(e.clientX, e.clientY) !== press.area) {
      showSnapPoints(false);
      startLift(press);
    }
    if (press.ghost) moveLift(press, e.clientX, e.clientY);
    else moveButton(press.area, press.button, press.btnLeft + dx, press.btnTop + dy);
  });
  const end = (e) => {
    if (!press || e.pointerId !== press.id) return;
    const p = press;
    press = null;
    previewEls[p.area]?.classList.remove("moving");
    showSnapPoints(false);
    if (p.ghost) {
      p.ghost.remove();
      Object.values(previewEls).forEach((el) => el.classList.remove("drop-target"));
      const btn = previewButton({ area: p.area, id: p.button });
      if (btn) btn.style.visibility = "";
      const left = e.clientX - p.grab.dx;
      const top = e.clientY - p.grab.dy;
      const target = dropTarget(e.clientX, e.clientY, { left, top, width: p.size.width, height: p.size.height });
      // Back inside its own section: an ordinary move. Anywhere else (including just
      // outside its own section, to grow it): a transfer.
      if (target === p.area && sectionAt(e.clientX, e.clientY) === p.area) moveButton(p.area, p.button, left, top);
      else transferButton(p.button, p.area, target, left, top);
      showSnapPoints(false);
    } else if (!p.moved) {
      const btn = p.target.closest("button[data-btn]");
      activeArea = p.area;
      selectedButton = btn ? { area: p.area, id: btn.dataset.btn } : null;
    }
    positionHandles();
  };
  preview.addEventListener("pointerup", end);
  preview.addEventListener("pointercancel", end);
}

// Tapping the empty, dimmed background deselects everything.
els.customize.addEventListener("pointerdown", (e) => {
  if (e.target !== els.customize) return;
  activeArea = null;
  selectedButton = null;
  positionHandles();
});

window.addEventListener("resize", () => {
  applySections(settings.sections, settings.buttonScale, settings.buttonPos);
  if (!els.customize.classList.contains("hidden")) {
    applySections(sectionChoice, buttonChoice, posChoice, previewEls);
    positionHandles();
  }
});

function openCustomize() {
  layoutChoice = draft.controlsLayout;
  scaleChoice = clone(draft.areaScale);
  buttonChoice = clone(draft.buttonScale);
  sectionChoice = clone(draft.sections);
  posChoice = clone(draft.buttonPos);
  customChoice = clone(draft.customSections);
  homeChoice = clone(draft.buttonHome);
  activeArea = null;
  selectedButton = null;
  showEditor(els.customize);
  renderLayoutPreview(); // after showing, so the preview can be measured
}

function closeCustomize() {
  $("customize-preview").replaceChildren();
  closeEditor();
  applyLayout(settings); // back to the saved layout; the real sections are measurable again
}

els.customize.querySelectorAll("[data-layout]").forEach((btn) => {
  btn.onclick = () => {
    layoutChoice = btn.dataset.layout;
    selectedButton = null; // its button may have moved to another section
    renderLayoutPreview();
  };
});

$("open-customize").onclick = openCustomize;
$("customize-reset").onclick = () => {
  layoutChoice = DEFAULTS.controlsLayout;
  scaleChoice = clone(DEFAULTS.areaScale);
  buttonChoice = clone(DEFAULTS.buttonScale);
  sectionChoice = clone(DEFAULTS.sections);
  posChoice = clone(DEFAULTS.buttonPos);
  customChoice = clone(DEFAULTS.customSections);
  homeChoice = clone(DEFAULTS.buttonHome);
  activeArea = null;
  selectedButton = null;
  renderLayoutPreview();
};
$("customize-cancel").onclick = closeCustomize;
$("customize-save").onclick = () => {
  draft.controlsLayout = layoutChoice;
  draft.areaScale = clone(scaleChoice);
  draft.buttonScale = clone(buttonChoice);
  draft.sections = clone(sectionChoice);
  draft.buttonPos = clone(posChoice);
  draft.customSections = clone(customChoice);
  draft.buttonHome = clone(homeChoice);
  closeCustomize();
  renderSettings();
};

// ---------- double-tap zone editor ----------
// Two draggable dividers split the screen into skip-back / play-pause / skip-forward
// areas. Save copies the editor's working values into the settings draft; they're only
// stored when the Settings dialog is confirmed.

const MIN_ZONE = 0.1; // no zone may be narrower than 10% of the width
const zonesEl = $("zones");
const zoneEls = zonesEl.querySelectorAll(".zone");
const dividerEls = zonesEl.querySelectorAll(".divider");
let zonesDraft = [...DEFAULT_TAP_ZONES];

function renderZones() {
  const edges = [0, ...zonesDraft, 1];
  zoneEls.forEach((zone, i) => {
    zone.style.left = `${edges[i] * 100}%`;
    zone.style.width = `${(edges[i + 1] - edges[i]) * 100}%`;
    zone.querySelector(".zone-pct").textContent = `${Math.round((edges[i + 1] - edges[i]) * 100)}%`;
  });
  dividerEls.forEach((div, i) => (div.style.left = `${zonesDraft[i] * 100}%`));
}

dividerEls.forEach((div, i) => {
  div.addEventListener("pointerdown", (e) => {
    div.setPointerCapture(e.pointerId);
    div.classList.add("dragging");
  });
  div.addEventListener("pointermove", (e) => {
    if (!div.hasPointerCapture(e.pointerId)) return;
    const lo = i === 0 ? MIN_ZONE : zonesDraft[0] + MIN_ZONE;
    const hi = i === 0 ? zonesDraft[1] - MIN_ZONE : 1 - MIN_ZONE;
    zonesDraft[i] = Math.min(hi, Math.max(lo, e.clientX / window.innerWidth));
    renderZones();
  });
  const stop = () => div.classList.remove("dragging");
  div.addEventListener("pointerup", stop);
  div.addEventListener("pointercancel", stop);
});

$("open-zones").onclick = () => {
  zonesDraft = [...draft.tapZones];
  renderZones();
  showEditor(zonesEl);
};
$("zones-reset").onclick = () => {
  zonesDraft = [...DEFAULT_TAP_ZONES];
  renderZones();
};
$("zones-cancel").onclick = closeEditor;
$("zones-save").onclick = () => {
  draft.tapZones = [...zonesDraft];
  closeEditor();
  renderSettings();
};

// ---------- confirmation box ----------
// askConfirm() shows a yes/no box above everything else and resolves to true only if
// the action button is pressed. Cancel, Esc and tapping outside resolve to false.

const confirmEl = $("confirm");
let resolveConfirm = null;

function askConfirm({ title, message, action }) {
  $("confirm-title").textContent = title;
  $("confirm-message").textContent = message;
  $("confirm-yes").textContent = action;
  confirmEl.classList.remove("hidden");
  $("confirm-no").focus(); // the safe choice gets focus, so a stray Enter doesn't reset
  return new Promise((resolve) => (resolveConfirm = resolve));
}

function answerConfirm(ok) {
  confirmEl.classList.add("hidden");
  resolveConfirm?.(ok);
  resolveConfirm = null;
}

const confirmOpen = () => !confirmEl.classList.contains("hidden");
$("confirm-yes").onclick = () => answerConfirm(true);
$("confirm-no").onclick = () => answerConfirm(false);
confirmEl.addEventListener("click", (e) => {
  if (e.target === confirmEl) answerConfirm(false);
});

// ---------- modals ----------

function openModal(panel) {
  panel.classList.remove("hidden");
  showControls();
}

function closeModals() {
  document.querySelectorAll(".modal").forEach((m) => m.classList.add("hidden"));
  showControls();
}

document.querySelectorAll(".modal").forEach((modal) => {
  // Tapping the dimmed backdrop (outside the dialog) closes it.
  modal.addEventListener("click", (e) => {
    if (e.target === modal || e.target.closest("[data-close]")) closeModals();
  });
});

// ---------- control bars ----------

$("open").onclick = openFile;
$("open-big").onclick = openFile;
els.back.onclick = () => seekBy(-settings.seekStep);
els.fwd.onclick = () => seekBy(settings.seekStep);
$("fullscreen").onclick = toggleFullscreen;
els.play.onclick = togglePause;
els.mute.onclick = () => mpv(command("cycle", ["mute"]));

els.seek.addEventListener("input", () => {
  state.seeking = true;
  els.time.textContent = formatTime(Number(els.seek.value));
  paintRange(els.seek);
  showControls();
});
els.seek.addEventListener("change", async () => {
  await mpv(command("seek", [Number(els.seek.value), "absolute"]));
  state.seeking = false;
});

els.volume.addEventListener("input", () => {
  paintRange(els.volume);
  mpv(setProperty("volume", Number(els.volume.value)));
  showControls();
});

document.addEventListener("keydown", (e) => {
  if (confirmOpen()) {
    if (e.key === "Escape") answerConfirm(false);
    return;
  }
  const editor = openEditor();
  if (editor) {
    if (e.key === "Escape") editor.querySelector("[data-cancel]").click();
    return;
  }
  if (modalOpen()) {
    if (e.key === "Escape") closeModals();
    return;
  }
  switch (e.key) {
    case " ":
      togglePause();
      break;
    case "ArrowLeft":
      seekBy(-5);
      break;
    case "ArrowRight":
      seekBy(5);
      break;
    case "f":
      toggleFullscreen();
      break;
    case "Escape":
      appWindow.setFullscreen(false);
      break;
    default:
      return;
  }
  e.preventDefault();
  showControls();
});

// Drag & drop a file onto the window to play it.
getCurrentWebview().onDragDropEvent((event) => {
  if (event.payload.type === "drop" && event.payload.paths.length) {
    loadFile(event.payload.paths[0]);
  }
});

// ---------- mpv state -> UI ----------

function updatePlayIcon() {
  els.play.innerHTML = state.paused || state.idle ? "&#9654;" : "&#10074;&#10074;";
}

function onProperty({ name, data }) {
  switch (name) {
    case "pause":
      state.paused = data;
      updatePlayIcon();
      showControls();
      break;
    case "time-pos":
      if (state.seeking) break;
      els.seek.value = data ?? 0;
      els.time.textContent = formatTime(data);
      paintRange(els.seek);
      break;
    case "duration":
      els.seek.max = data ?? 0;
      els.duration.textContent = formatTime(data);
      paintRange(els.seek);
      break;
    case "media-title":
      els.title.textContent = data ?? "";
      break;
    case "volume":
      els.volume.value = data;
      paintRange(els.volume);
      break;
    case "mute":
      els.mute.innerHTML = data ? "&#128263;" : "&#128266;";
      break;
    case "idle-active":
      state.idle = data;
      document.body.classList.toggle("idle", data);
      applySections(settings.sections, settings.buttonScale, settings.buttonPos); // the playback group was just shown or hidden
      els.empty.classList.toggle("hidden", !data);
      els.tracksBtn.disabled = data;
      if (data) els.tracksPanel.classList.add("hidden");
      updatePlayIcon();
      showControls();
      break;
  }
}

async function start() {
  paintRange(els.volume);
  updateSkipLabels();
  applyLayout(settings);
  try {
    // Listen first so the initial property values emitted during init aren't missed.
    await observeProperties(OBSERVED_PROPERTIES, onProperty);
    await init({
      initialOptions: {
        vo: "gpu-next",
        hwdec: settings.hwdec,
        "sub-scale": String(settings.subScale),
        "keep-open": "yes",
        "force-window": "yes",
        idle: "yes",
      },
      observedProperties: OBSERVED_PROPERTIES,
    });
  } catch (e) {
    console.error("mpv init failed:", e);
    els.empty.innerHTML = `<p>Failed to start mpv:<br>${String(e)}</p><p>Run <code>npm run setup-lib</code> and restart.</p>`;
  }
}

start();
