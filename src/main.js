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
  // Where each section sits; see placeSection(). fx/fy: 0 = left/top edge, 0.5 = centered,
  // 1 = right/bottom edge. w / h: fraction of the window width / height, or null to fit
  // the content.
  sections: {
    top: { fx: 0.5, fy: 0, w: 1, h: null },
    bottom: { fx: 0.5, fy: 1, w: 1, h: null },
    center: { fx: 0.5, fy: 0.5, w: null, h: null },
  },
};
// How to apply settings that aren't rows in the General tab. Button sizes and section
// placement have no entry: Confirm re-applies them after everything else (applySections).
const EXTRA_APPLY = {
  controlsLayout: (v) => applyControlsLayout(v),
  areaScale: (v) => applyAreaScale(v),
};
// Which settings each tab's "Reset this tab" resets.
const TAB_KEYS = {
  general: SETTINGS.map((s) => s.key),
  customize: ["tapZones", "controlsLayout", "areaScale", "buttonScale", "sections"],
};

const clone = (obj) => structuredClone(obj);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const settings = clone(DEFAULTS);
try {
  Object.assign(settings, JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? {});
} catch {}
if (!Array.isArray(settings.tapZones) || settings.tapZones.length !== 2) settings.tapZones = DEFAULT_TAP_ZONES;
if (!["bar", "center"].includes(settings.controlsLayout)) settings.controlsLayout = DEFAULTS.controlsLayout;
settings.areaScale = Object.fromEntries(
  Object.entries(DEFAULTS.areaScale).map(([k, d]) => [k, Number(settings.areaScale?.[k]) || d]),
);
settings.sections = Object.fromEntries(
  Object.entries(DEFAULTS.sections).map(([area, d]) => {
    const s = settings.sections?.[area] ?? {};
    const frac = (v, fallback) => (typeof v === "number" && v >= 0 && v <= 1 ? v : fallback);
    const size = (v, fallback) => (v === null || (typeof v === "number" && v > 0 && v <= 1) ? v : fallback);
    return [area, { fx: frac(s.fx, d.fx), fy: frac(s.fy, d.fy), w: size(s.w, d.w), h: size(s.h, d.h) }];
  }),
);
// Button sizes are { w, h }; older saves stored a single number for both.
settings.buttonScale = Object.fromEntries(
  Object.keys(DEFAULTS.buttonScale).map((area) => [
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
    (same(draft.areaScale, DEFAULTS.areaScale) ? "" : ` · Sizes: top ${pct(top)}, bottom ${pct(bottom)}, playback ${pct(center)}`) +
    (resizedButtons ? ` · ${resizedButtons} button${resizedButtons === 1 ? "" : "s"} resized` : "") +
    (same(draft.sections, DEFAULTS.sections) ? "" : " · Sections moved or resized");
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
  // Button sizes and section positions depend on everything above, so apply them last.
  applySections(settings.sections, settings.buttonScale);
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

// ---------- controls layout ----------
// Moves the back / play / forward buttons between the bottom bar and the
// mid-screen container. The buttons keep their ids and handlers either way.

const playbackButtons = () => [els.back, els.play, els.fwd];

function applyControlsLayout(layout) {
  if (layout === "center") els.centerControls.append(...playbackButtons());
  else els.controls.querySelector(".button-row").prepend(...playbackButtons());
}

// ---------- sections: size, width and position ----------
// The top bar, bottom bar and centered playback group are "sections". Each is scaled
// with CSS `zoom`, which enlarges everything inside it (buttons, text, padding). Its
// width and position are applied as percentages of the window, which zoom doesn't affect.

const AREAS = {
  top: () => els.topbar,
  bottom: () => els.controls,
  center: () => els.centerControls,
};
const MIN_SCALE = 0.5;
const MAX_SCALE = 1.75;

function applyAreaScale(scale) {
  for (const [key, el] of Object.entries(AREAS)) el().style.zoom = scale[key];
}

// Every resizable button carries its id in data-btn too, so preview copies (whose ids
// are stripped) can still be matched to it.
Object.values(AREAS).forEach((el) => el().querySelectorAll("button[id]").forEach((b) => (b.dataset.btn = b.id)));
playbackButtons().forEach((b) => (b.dataset.btn = b.id));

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
  btns.forEach((b) => Object.assign(b.style, { zoom: "", width: "", height: "", minWidth: "" }));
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

// Placement. `fx`/`fy` position a section within the free space on each axis
// (0 = left/top edge, 0.5 = centered, 1 = right/bottom edge), so a section at an edge,
// corner or the center stays there when its size or the window size changes. `w` / `h`
// are the width / height as fractions of the window's, or null to fit the content.
function placeSection(el, area, pos, buttonScale) {
  Object.assign(el.style, { right: "auto", bottom: "auto", transform: "none", left: "0", top: "0" });
  // Reference size: the section at its default size with plain buttons.
  setSectionSize(el, DEFAULTS.sections[area]);
  sizeButtons(el, area, {}, 1, 1);
  const ref = el.getBoundingClientRect();
  if (!ref.width) return; // not displayed (e.g. empty playback group); placed when shown
  const sx = pos.w == null ? 1 : Math.max(MIN_STRETCH, (pos.w * innerWidth) / ref.width);
  const sy = pos.h == null ? 1 : Math.max(MIN_STRETCH, (pos.h * innerHeight) / ref.height);
  sizeButtons(el, area, buttonScale, sx, sy);
  setSectionSize(el, pos);
  const r = el.getBoundingClientRect();
  el.style.left = `${((pos.fx * Math.max(0, innerWidth - r.width)) / innerWidth) * 100}%`;
  el.style.top = `${((pos.fy * Math.max(0, innerHeight - r.height)) / innerHeight) * 100}%`;
}

function applySections(sections, buttonScale, root = null) {
  for (const [area, el] of Object.entries(AREAS)) placeSection(root?.[area] ?? el(), area, sections[area], buttonScale);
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
let activeArea = null; // section whose handles are shown
let selectedButton = null; // { area, id } of the button being resized
let previewEls = {}; // area key -> its preview copy

function renderLayoutPreview() {
  applyControlsLayout(layoutChoice);
  previewEls = {};
  for (const [key, el] of Object.entries(AREAS)) {
    const copy = el().cloneNode(true);
    copy.removeAttribute("id");
    copy.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
    // Copies have no handlers, but keep sliders from being dragged and buttons from
    // being tabbed to as if they worked.
    copy.querySelectorAll("input").forEach((n) => (n.inert = true));
    copy.querySelectorAll("button").forEach((n) => (n.tabIndex = -1));
    copy.classList.remove("hidden");
    copy.dataset.area = key;
    copy.style.zoom = scaleChoice[key];
    previewEls[key] = copy;
  }
  $("customize-preview").replaceChildren(...Object.values(previewEls));
  applySections(sectionChoice, buttonChoice, previewEls); // after insertion, so sizes can be measured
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
const scaleHandle = handleEl("scale");
const leftHandle = handleEl("left");
const rightHandle = handleEl("right");
const topHandle = handleEl("top");
const bottomHandle = handleEl("bottom");
const buttonHandle = handleEl("button");
const buttonWidthHandle = handleEl("button-w");
const buttonHeightHandle = handleEl("button-h");
const ALL_HANDLES = [scaleHandle, leftHandle, rightHandle, topHandle, bottomHandle, buttonHandle, buttonWidthHandle, buttonHeightHandle];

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
    putHandle(scaleHandle, rect.right, rect.bottom);
    scaleHandle.textContent = `⤡ ${Math.round(scaleChoice[activeArea] * 100)}%`;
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

// Distance of (x, y) from a rect's center relative to the starting distance: dragging
// a corner handle outward grows, inward shrinks.
const centerRatio = (s, x, y) => Math.hypot(x - s.cx, y - s.cy) / Math.hypot(s.x - s.cx, s.y - s.cy);
const centerOf = (r) => ({ cx: r.left + r.width / 2, cy: r.top + r.height / 2 });

// ⤡ on the active section: scale it, but only as far as it fits without overlapping
// another section.
dragHandle(
  scaleHandle,
  (e) => {
    const r = activeArea && shownRect(previewEls[activeArea]);
    return r && { area: activeArea, x: e.clientX, y: e.clientY, ...centerOf(r), scale: scaleChoice[activeArea] };
  },
  (s, x, y) => {
    const el = previewEls[s.area];
    const prev = scaleChoice[s.area];
    const target = Math.round(clamp(s.scale * centerRatio(s, x, y), MIN_SCALE, MAX_SCALE) * 20) / 20; // 5% steps
    const fits = (scale) => {
      el.style.zoom = scale;
      placeSection(el, s.area, sectionChoice[s.area], buttonChoice);
      return !overlapsOthers(s.area, el.getBoundingClientRect());
    };
    // Step from the requested size back toward the current one until it fits.
    const step = target > prev ? -0.05 : 0.05;
    let scale = target;
    while (Math.abs(scale - prev) > 0.001 && !fits(scale)) scale = Math.round((scale + step) * 20) / 20;
    if (Math.abs(scale - prev) <= 0.001) fits(prev);
    scaleChoice[s.area] = scale;
    positionHandles();
  },
);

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
      placeSection(el, s.area, pos, buttonChoice);
      const size = el.getBoundingClientRect()[a.extent];
      const newLo = side === a.start ? Math.max(0, hi - size) : lo;
      const free = view - size;
      pos[a.size] = Math.min(1, size / view);
      pos[a.frac] = free > 0 ? clamp(newLo / free, 0, 1) : 0.5;
      placeSection(el, s.area, pos, buttonChoice);
      if (overlapsOthers(s.area, el.getBoundingClientRect())) placeSection(el, s.area, prev, buttonChoice);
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
      // A content-fit section would just grow or shrink around the button, so fix its
      // current size first; that gives the button a container to fit in.
      const pos = sectionChoice[area];
      const sr = el.getBoundingClientRect();
      if (pos.w == null) pos.w = sr.width / innerWidth;
      if (pos.h == null) pos.h = sr.height / innerHeight;
      placeSection(el, area, pos, buttonChoice);
      const r = btn.getBoundingClientRect();
      return { area, id, x: e.clientX, y: e.clientY, ...centerOf(r), w: r.width, h: r.height, section: el.getBoundingClientRect() };
    },
    (s, x, y) => {
      const el = previewEls[s.area];
      const prev = { ...ownSize(buttonChoice, s.area, s.id) };
      const start = s.own ?? (s.own = prev);
      // Width grows toward the handle; height grows both ways (rows center their buttons).
      const rw = mode === "both" ? centerRatio(s, x, y) : mode === "w" ? (s.w + x - s.x) / s.w : 1;
      const rh = mode === "both" ? centerRatio(s, x, y) : mode === "h" ? (s.h + 2 * (y - s.y)) / s.h : 1;
      const target = {
        w: round5(clamp(start.w * rw, MIN_BUTTON_SCALE, MAX_BUTTON_SCALE)),
        h: round5(clamp(start.h * rh, MIN_BUTTON_SCALE, MAX_BUTTON_SCALE)),
      };
      // Fits = the section kept its outline AND no button sticks out of it (a section with
      // a fixed size doesn't grow, its content would just overflow).
      const fits = (own) => {
        setOwnSize(s.area, s.id, own);
        placeSection(el, s.area, sectionChoice[s.area], buttonChoice);
        const sr = el.getBoundingClientRect();
        const inside = [...el.querySelectorAll("button[data-btn]")].every((b) => {
          const r = b.getBoundingClientRect();
          return r.left >= sr.left - 1 && r.top >= sr.top - 1 && r.right <= sr.right + 1 && r.bottom <= sr.bottom + 1;
        });
        return inside && sameRect(sr, s.section);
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

// A section snapped to anchor (ax, ay) has its own matching point (e.g. its top-right
// corner, or its center) on the screen's, so that's where each dot is drawn.
function showSnapPoints(show, active = null) {
  $("snap-points").classList.toggle("hidden", !show);
  SNAP_ANCHORS.forEach(({ ax, ay }, i) => {
    snapDots[i].style.left = `${clamp(ax * innerWidth, 10, innerWidth - 10)}px`;
    snapDots[i].style.top = `${clamp(ay * innerHeight, 10, innerHeight - 10)}px`;
    snapDots[i].classList.toggle("on", !!active && active.ax === ax && active.ay === ay);
  });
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
  placeSection(previewEls[area], area, pos, buttonChoice);
  positionHandles();
}

// A press on a section either moves it (once the pointer travels a little) or, if it's
// just a tap, makes it the active section and selects the tapped button, if any.
{
  let press = null;
  const preview = $("customize-preview");
  preview.addEventListener("pointerdown", (e) => {
    const area = Object.keys(previewEls).find((k) => previewEls[k].contains(e.target));
    if (!area) return;
    const r = previewEls[area].getBoundingClientRect();
    press = { area, id: e.pointerId, x: e.clientX, y: e.clientY, left: r.left, top: r.top, w: r.width, h: r.height, target: e.target, moved: false };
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
      previewEls[press.area].classList.add("moving");
    }
    moveSection(press.area, press.w, press.h, press.left + dx, press.top + dy);
  });
  const end = (e) => {
    if (!press || e.pointerId !== press.id) return;
    previewEls[press.area].classList.remove("moving");
    if (!press.moved) {
      const btn = press.target.closest("button[data-btn]");
      activeArea = press.area;
      selectedButton = btn ? { area: press.area, id: btn.dataset.btn } : null;
    }
    press = null;
    showSnapPoints(false);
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
  applySections(settings.sections, settings.buttonScale);
  if (!els.customize.classList.contains("hidden")) {
    applySections(sectionChoice, buttonChoice, previewEls);
    positionHandles();
  }
});

function openCustomize() {
  layoutChoice = draft.controlsLayout;
  scaleChoice = clone(draft.areaScale);
  buttonChoice = clone(draft.buttonScale);
  sectionChoice = clone(draft.sections);
  activeArea = null;
  selectedButton = null;
  showEditor(els.customize);
  renderLayoutPreview(); // after showing, so the preview can be measured
}

function closeCustomize() {
  applyControlsLayout(settings.controlsLayout);
  $("customize-preview").replaceChildren();
  closeEditor();
  applySections(settings.sections, settings.buttonScale); // the real sections are measurable again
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
      applySections(settings.sections, settings.buttonScale); // the playback group was just shown or hidden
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
  applyControlsLayout(settings.controlsLayout);
  applyAreaScale(settings.areaScale);
  applySections(settings.sections, settings.buttonScale);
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
