// Drive Replay: opens a drive log from Boostbook's Logger and plays it back on a 3D map, with
// the car close up, its instruments, lap times and charts. Everything runs in the browser.

import {
  readLog, logBytes, keepLog, exportLog, parseLog, processLog, at, headingAt, value, findStartLine, lapsFor, delta, toKml, toCsv, formatTime,
  channelText, hudRows, speedAt, drivetrain, valuesHtml, esc, extent, SHARE_ID, shareApi, sharedWithoutGps,
  ghostAt, ghostText, lineIn,
} from "./drivelog.js";
import { ReplayMap, BASEMAPS, driveBounds } from "./maplayer.js";
import { CarView } from "./carview.js";
import { SIZE, GENERIC, models, modelFor, chassisOf, loadModel, PAINTS } from "./car3d.js";
import { Timeline, StripChart, drawGG, drawIncline, SERIES } from "./charts.js";
import { HOSTED, EMBEDDED, asset } from "./site.js";
import { shownText, shownUnit } from "./units.js";
import { MAX_LINES, usualChart, chartGroups, addNames, chartKey, firstChart, matches } from "./chartpick.js";

const $ = (s) => document.querySelector(s);
// What the viewer chose last time (the camera, the chart's values), kept in this browser only.
const recall = (key) => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
const remember = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage blocked */ } };
const CAMERAS = ["chase", "top", "free", "fit"];
const state = { mode: CAMERAS.includes(recall("replayCamera")) ? recall("replayCamera") : "chase", drive: null, t: 0, playing: false, rate: 1, laps: [], line: null, ref: null, map: null, view: null, dirty: true };
const COLOUR_BY = ["GPS speed", "Height", "Sideways g", "Forward g", "Pedal", "Rear axle", "Front axle", "xDrive (est.)", "Boost", "RPM", "Pitch", "Roll"];

// MARK: opening a drive

async function open(source, label) {
  $("#load-error").hidden = true;
  // a long drive takes seconds to work out: say so, and let the page draw that before the work starts.
  document.body.classList.add("busy");
  $("#load-busy").hidden = false;
  try {
    const bytes = await logBytes(source);
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
    const drive = processLog(parseLog(await readLog(bytes, label)));
    // the file's bytes (gzipped if it was a plain .bblog, while the drive shows) are kept for the .bblog export,
    // not the log's text too.
    drive.kept = keepLog(bytes, label);
    drive.keptName = label;
    // a drive shared without its GPS plays with no map.
    document.body.classList.toggle("no-map", sharedWithoutGps(drive));
    if (!drive.hasGps && !sharedWithoutGps(drive)) {
      throw new Error(drive.header.source?.device === "ble-can-logger"
        ? "This logger session has no GPS fixes to draw: the logger had no fix while it recorded. Imported in the Boostbook app with Record this iPhone's GPS too on, a drive has the iPhone's track instead."
        : "This drive has no GPS fixes to draw. Was Location allowed for Boostbook?");
    }
    show(drive, label);
  } catch (e) {
    console.error(e);
    $("#empty").hidden = false; $("#player").hidden = true;
    $("#load-error").textContent = e.message || String(e);
    $("#load-error").hidden = false;
  } finally {
    document.body.classList.remove("busy");
    $("#load-busy").hidden = true;
  }
}

function show(drive, label) {
  pause();
  state.drive = drive;
  state.t = 0;
  $("#empty").hidden = true;
  $("#player").hidden = false;
  $("#export-kml").disabled = $("#export-csv").disabled = $("#export-bblog").disabled = false;
  const name = drive.header.name || label || "Drive";
  $("#drive-name").textContent = `${name}${drive.started ? ` · ${drive.started.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}` : ""}`;
  document.title = `${name} · Drive Replay`;
  $("#duration").textContent = formatTime(drive.duration);

  const car = drive.header.car || {};
  // From the log's word, else the chassis (an F20 drives the rear) and its axle values.
  const { driven, xdrive } = drivetrain(car, drive.byName);
  // What xDrive passes, worked out, where the log has the clutch's figure; else that figure.
  const axle = xdrive === "front" ? "Front axle" : "Rear axle";
  state.secondary = drive.byName["xDrive (est.)"] ? "xDrive (est.)" : axle;
  state.xdrive = xdrive;
  // The readout's rows: the values this drive has, the pedal else the throttle valve, xDrive's by its axle.
  const labels = { "xDrive (est.)": `${axle} (est.)` };
  state.hud = hudRows(drive).map((name) => {
    const label = document.createElement("span"), out = document.createElement("strong");
    label.textContent = labels[name] ?? name;
    out.textContent = "—";
    label.dataset.label = out.dataset.value = name;
    return { name, channel: drive.byName[name], label, out };
  });
  $("#hud-grid").replaceChildren(...state.hud.flatMap((r) => [r.label, r.out]));

  // A new map and close-up for each drive: its drivetrain may differ.
  if (state.map) state.map.map.remove();
  state.map = new ReplayMap($("#map"), { driven, xdrive, bounds: driveBounds(drive) });
  state.map.onModeChange = (mode) => { state.mode = mode; markMode(mode); };
  state.map.onCredits = liftForCredits;
  liftForCredits();
  state.mapReady = false;
  state.view?.dispose();
  $("#car-view").replaceChildren();
  state.view = new CarView($("#car-view"), { driven, xdrive });
  state.view.onChange = () => { state.dirty = true; };
  state.view.setXray($("#xray").checked);
  state.wheelbase = SIZE.wheelbase;
  $("#car-credit").hidden = true;
  $("#car-caption").textContent = xdrive === "none"
    ? `${car.model || "The car"}: drive to the ${driven} wheels.`
    : `${car.model || "The car"}: the ${driven} axle always drives; xDrive's clutch sends torque to the ${xdrive === "rear" ? "rear" : "front"} axle. Drag to turn.`;
  // The car's own model, when there is one (drawn simply until it loads), unless another is picked.
  chooseCar("auto");

  // A logger session with the iPhone's track and motion: its own tracks, and whose motion to show.
  $("#tracks-pick").hidden = !drive.tracks;
  $("#motion-pick").hidden = !drive.motionSources;
  applyMotionSource();
  state.line = findStartLine(drive);
  state.other = null;
  state.ghostChoice = null;
  setLaps();
  fillColourBy();
  fillChips();
  fillInfo();
  state.map.ready.then(() => {
    state.map.setBasemap($("#basemap").value);
    state.map.setExaggeration(+$("#exaggeration").value);
    colourTrack();
    state.map.setSourceTracks(drive.tracks, $("#tracks").value === "both");
    state.map.setStartLine(drive, state.line);
    state.map.setMarks(drive);
    setMode(state.mode);
    state.mapReady = true;
    state.dirty = true;
  });
  state.dirty = true;
}

// MARK: the car

const thumb = (file) => asset(`cars/thumbs/${(file || GENERIC.file).replace(/\.glb$/, "")}.webp`);
const shortName = (entry) => (entry && !entry.generic ? `${entry.series} ${entry.chassis[0]}` : "Sports car");

/** Draws the drive's car as `choice`: "auto" (the log's car, its nearest model, else the generic
 *  sports car), "generic.glb", or a model's file. The car from simple shapes only if a model won't load. */
async function chooseCar(choice) {
  const drive = state.drive, car = drive.header.car || {};
  state.carChoice = choice;
  const list = await models(), logs = await modelFor(car);
  const entry = (choice === "auto" ? logs : list.find((m) => m.file === choice)) || GENERIC;
  if (state.drive !== drive || state.carChoice !== choice) return;
  // With no models in this copy (the hosted page and the app: their licences), only the generic car: nothing to pick.
  $("#car-pick").hidden = !list.length;
  $("#car-pick-btn img").src = thumb(entry.file);
  $("#car-pick-btn span").textContent = shortName(entry);
  fillCarList(list, logs);
  let model = null;
  try { model = await loadModel(entry); } catch (e) { console.warn("The car's model didn't load; drawing it simply.", e); }
  if (state.drive !== drive || state.carChoice !== choice) return;
  state.view.setModel(model, car.paint);
  state.map.carLayer.setModel(model, car.paint);
  state.wheelbase = model ? model.info.wheelbase : SIZE.wheelbase;
  state.view.setXray($("#xray").checked);
  state.dirty = true;
  // The generic car is our own: no credit to give.
  $("#car-credit").hidden = !model || !!model.info.generic;
  if ($("#car-credit").hidden) return;
  // Credit, as its licence asks: the work, its author and the licence.
  const i = model.info;
  const link = Object.assign(document.createElement("a"), { href: i.source, target: "_blank", rel: "noopener", textContent: i.title });
  $("#car-credit").replaceChildren(link, ` by ${i.author}, ${i.license}`,
    ...(choice !== "auto" || entry.exact ? [] : [document.createElement("br"), `the nearest there is to the ${chassisOf(car) || car.model}`]));
}

/** The list to pick from: the log's car (as `logs`, the model it picks) first, then every model
 *  and the generic car, each with its picture. */
function fillCarList(list, logs) {
  const car = state.drive.header.car || {};
  const item = (value, file, title, note) => {
    const li = document.createElement("li");
    li.setAttribute("role", "option");
    li.tabIndex = -1;
    li.dataset.value = value;
    li.setAttribute("aria-selected", value === state.carChoice);
    const img = Object.assign(document.createElement("img"), { src: thumb(file), alt: "", loading: "lazy", width: 84, height: 42 });
    li.append(img, Object.assign(document.createElement("strong"), { textContent: title }), Object.assign(document.createElement("small"), { textContent: note }));
    return li;
  };
  const fromLog = item("auto", logs?.file, "The drive's car", `${car.model || chassisOf(car) || "Not in the log"}: ${logs ? shortName(logs) : "a generic sports car"}`);
  fromLog.classList.add("auto");
  $("#car-list").replaceChildren(fromLog,
    ...list.map((m) => item(m.file, m.file, m.title, [m.chassis.join(", "), m.near.length ? `like ${m.near.join(", ")}` : ""].filter(Boolean).join(" · "))),
    item(GENERIC.file, GENERIC.file, GENERIC.title, "For any car there's no model of"));
}

function openCarList(open = true) {
  const list = $("#car-list");
  list.hidden = !open;
  $("#car-pick-btn").setAttribute("aria-expanded", open);
  if (open) (list.querySelector('[aria-selected="true"]') || list.firstElementChild)?.focus();
}

function pickCar(li) {
  openCarList(false);
  $("#car-pick-btn").focus();
  if (li && li.dataset.value !== state.carChoice) chooseCar(li.dataset.value);
}

// MARK: resizing

/** The side panel's width, the chart's height and the car view's height, dragged and kept. */
const LAYOUT = { "--side-w": [370, 260, () => innerWidth - 320], "--chart-h": [170, 50, () => innerHeight * 0.6], "--car-h": [250, 150, () => innerHeight * 0.7] };
let layout = {};
try { layout = JSON.parse(localStorage.getItem("replayLayout")) || {}; } catch { /* storage blocked */ }

function setLayout(name, px) {
  const [usual, lo, hi] = LAYOUT[name];
  if (px == null) delete layout[name];
  else layout[name] = Math.round(Math.max(lo, Math.min(hi(), px)));
  $("#player").style.setProperty(name, `${layout[name] ?? usual}px`);
  state.map?.map.resize();
  state.dirty = true;
}

/** Dragging `handle` sets `name` from where the pointer is: `size(event, start)`. */
function splitter(handle, name, rows, size) {
  let start = null;
  handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    start = { x: e.clientX, y: e.clientY, px: layout[name] ?? LAYOUT[name][0] };
    handle.classList.add("dragging");
    document.body.classList.add("resizing", rows ? "rows" : "cols");
  });
  handle.addEventListener("pointermove", (e) => { if (start) setLayout(name, size(e, start)); });
  const end = () => {
    if (!start) return;
    start = null;
    handle.classList.remove("dragging");
    document.body.classList.remove("resizing", "rows", "cols");
    try { localStorage.setItem("replayLayout", JSON.stringify(layout)); } catch { /* storage blocked */ }
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
  handle.addEventListener("dblclick", () => { setLayout(name, null); end(); try { localStorage.setItem("replayLayout", JSON.stringify(layout)); } catch { /* storage blocked */ } });
}

// MARK: the touch layout

// A phone either way up, an iPad upright or any small window: one screen of map, play and a panel
// of tabs (replay.css body.compact). The chart moves into the panel's Chart tab; the close-up
// shows on its Car tab. Only the chosen tab draws, which a phone's battery notices.
const COMPACT = matchMedia("(max-width: 980px), (max-height: 560px)");
const WIDE_TABS = ["values", "laps", "info"];

function selectTab(name) {
  for (const t of document.querySelectorAll(".tabs button")) {
    t.setAttribute("aria-selected", t.dataset.tab === name);
    const body = $(`#tab-${t.dataset.tab}`);
    if (body) body.hidden = t.dataset.tab !== name;
  }
  $(".side").dataset.tab = name;
  state.dirty = true;
}

function fitLayout() {
  const compact = COMPACT.matches, was = document.body.classList.contains("compact");
  document.body.classList.toggle("compact", compact);
  document.body.classList.toggle("landscape", compact && innerWidth > innerHeight);
  if (compact !== was) {
    const windowLabel = $("#window").closest("label");
    if (compact) {
      $("#tab-chart .chart-head").append(windowLabel, $("#chips"));
      $("#tab-chart").append($("#chart"));
      const kept = recall("replayPanel");
      selectTab(document.querySelector(`.tabs [data-tab="${kept}"]`) ? kept : "chart");
    } else {
      $(".controls").append(windowLabel);
      $(".transport").append($("#chips"), $("#chart"));
      if (!WIDE_TABS.includes($(".side").dataset.tab)) selectTab("values");
    }
  }
  state.map?.map.resize();
  state.dirty = true;
}

/** What's on screen to draw: everything, or in the touch layout only the chosen tab's. */
function showing() {
  const compact = document.body.classList.contains("compact"), tab = $(".side").dataset.tab;
  return { car: !compact || tab === "car", chart: !compact || tab === "chart", values: !compact || tab === "values" };
}

function setLaps() {
  const d = state.drive;
  state.laps = lapsFor(d, state.line);
  state.ref = state.laps.find((l) => l.best) || null;
  timeline.set(d, state.laps);
  chart.set(d, state.laps);
  state.map?.ready.then(() => state.map.setStartLine(d, state.line));
  fillLaps();
  if (state.other) state.other.laps = lapsFor(state.other.drive, lineIn(d, state.line, state.other.drive));
  fillGhost();
  state.dirty = true;
}

// MARK: the ghost car

/** The ghost's choices: none, a lap of this drive (its best first), the best lap of another drive opened for it. */
function fillGhost() {
  const sel = $("#ghost"), laps = state.laps, other = state.other;
  const otherBest = other?.laps.find((l) => l.best);
  const options = [["", "None"]];
  if (otherBest) options.push(["other", `${other.name}: lap ${otherBest.n}, ${formatTime(otherBest.time, 2)}`]);
  for (const l of laps) options.push([`lap:${l.n}`, `Lap ${l.n}, ${formatTime(l.time, 2)}${l.best ? " (best)" : ""}`]);
  sel.replaceChildren(...options.map(([v, text]) => Object.assign(document.createElement("option"), { value: v, textContent: text })));
  // The other drive's best once it's opened; else this drive's best lap, which shows on every other lap.
  const want = state.ghostChoice ?? (otherBest ? "other" : laps.find((l) => l.best) ? `lap:${laps.find((l) => l.best).n}` : "");
  sel.value = options.some(([v]) => v === want) ? want : "";
  state.ghostChoice = sel.value;
  $("#ghost-note").textContent = other && !otherBest
    ? `${other.name} has no lap through this drive's start/finish line: is it the same track?`
    : laps.length || otherBest ? "The ghost drives its lap again from the line, beside each lap you watch: the gap is in the readout." : "";
}

/** The ghost chosen: {drive, lap}, or null. */
function ghostChoice() {
  const c = $("#ghost").value;
  if (c === "other") return state.other ? { drive: state.other.drive, lap: state.other.laps.find((l) => l.best) } : null;
  if (c.startsWith("lap:")) return { drive: state.drive, lap: state.laps.find((l) => l.n === +c.slice(4)) };
  return null;
}

async function openGhost(file) {
  const note = $("#ghost-note");
  note.textContent = "Opening…";
  try {
    const other = processLog(parseLog(await readLog(file)));
    if (!other.hasGps) throw new Error("That drive has no GPS fixes, so no laps.");
    const name = other.header.name || file.name || "Other drive";
    state.other = { drive: other, name, laps: lapsFor(other, lineIn(state.drive, state.line, other)) };
    state.ghostChoice = null;
    fillGhost();
    state.dirty = true;
  } catch (e) {
    note.textContent = e.message || String(e);
  }
}

// MARK: playback

function play() {
  if (!state.drive) return;
  if (state.t >= state.drive.duration) state.t = 0;
  state.playing = true;
  playIcon("pause");
}

function pause() {
  state.playing = false;
  playIcon("play");
}

function playIcon(icon) {
  $("#play use").setAttribute("href", `#i-${icon}`);
  $("#play").setAttribute("aria-label", icon === "play" ? "Play" : "Pause");
}

function seek(t) {
  if (!state.drive) return;
  state.t = Math.min(state.drive.duration, Math.max(0, t));
  state.dirty = true;
}

/** A finger or the mouse dragging the timeline or the chart: the map's camera follows at most
 *  SCRUB_MAP_MS apart, so the iPhone isn't asked for a new place's map every frame, and lands where
 *  the drag stops at once. */
const SCRUB_MAP_MS = 120;
let mapAt = 0;
function scrub(on) {
  state.scrubbing = on;
  if (!on) { mapAt = 0; showMap(); }
}

/** The map at the latest pose drawn (state.mapNext), now, or while scrubbing once SCRUB_MAP_MS have passed. */
function showMap() {
  if (!state.mapNext || !state.map) return;
  const now = performance.now();
  if (state.scrubbing && now - mapAt < SCRUB_MAP_MS) return;
  state.map.show(...state.mapNext);
  state.mapNext = null;
  mapAt = now;
}

let last = performance.now();
// Frames a second while playing (window.replay.fps), for comparing browsers and the Mac app's
// web view; ?fps shows it in the page's title too.
const meter = { frames: 0, since: performance.now(), show: new URLSearchParams(location.search).has("fps") };
function frame(now) {
  // the next frame first, so one that throws doesn't stop playback for good.
  requestAnimationFrame(frame);
  try { step(now); } catch (e) { if (!frame.failed) console.error("A frame failed to draw.", e); frame.failed = true; }
}

function step(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (state.playing) meter.frames++;
  if (now - meter.since >= 1000) {
    if (meter.frames) window.replay.fps = Math.round((meter.frames * 1000) / (now - meter.since));
    if (meter.show && meter.frames) document.title = `${window.replay.fps} fps · Drive Replay`;
    meter.frames = 0; meter.since = now;
  }
  const d = state.drive;
  let simDt = 0;
  if (d && state.playing) {
    simDt = dt * state.rate;
    state.t += simDt;
    if (state.t >= d.duration) { state.t = d.duration; pause(); }
    state.dirty = true;
  }
  if (d && state.dirty) {
    state.dirty = false;
    draw(simDt);
  } else if (d) showMap(); // a scrub's last place, once its wait is over
}

/** What the car was doing at t, for the 3D views. */
function carState(t, dt) {
  const d = state.drive;
  const { kmh: speed, from: speedFrom, both: speedBoth } = speedAt(d, t);
  const wheels = ["Wheel FL", "Wheel FR", "Wheel RL", "Wheel RR"].map((n) => value(d, n, t));
  // Steering from how fast it turns at this speed: a bicycle model's angle.
  let yaw = d.hasMotion ? at(d, d.yaw, t) : value(d, "Yaw rate", t);
  if (!Number.isFinite(yaw)) yaw = 0;
  const v = speed / 3.6;
  const steer = v > 3 ? Math.max(-35, Math.min(35, Math.atan((state.wheelbase * yaw * Math.PI / 180) / v) * 180 / Math.PI)) : 0;
  const longG = d.hasMotion ? at(d, d.longG, t) : value(d, "Longitudinal", t);
  const pedal = value(d, "Pedal", t);
  const braking = Number.isFinite(longG) && longG < -0.12 && !(pedal > 5) ? Math.min(1, (-longG - 0.1) / 0.6) : 0;
  return {
    dt, speed, speedFrom, speedBoth, steer, braking,
    wheels: wheels.every(Number.isFinite) ? wheels : null,
    engine: value(d, "Torque", t),
    secondary: value(d, state.secondary, t),
    rpm: value(d, "RPM", t),
    boost: value(d, "Boost", t),
  };
}

const fmt = (v, digits = 0, unit = "") => (Number.isFinite(v) ? `${v.toFixed(digits)}${unit ? ` ${unit}` : ""}` : "—");

function draw(dt) {
  const d = state.drive, t = state.t;
  const pose = {
    lat: at(d, d.lat, t), lon: at(d, d.lon, t), heading: headingAt(d, t),
    pitch: d.hasMotion ? at(d, d.pitch, t) : 0, roll: d.hasMotion ? at(d, d.roll, t) : 0, distance: at(d, d.dist, t),
  };
  const cs = carState(t, dt);
  const lap = state.laps.find((l) => t >= l.start && t < l.end);
  const ghost = ghostAt(d, lap, ghostChoice(), t);
  state.mapNext = [pose, cs, ghost];
  showMap();
  const torque = cs.engine, second = cs.secondary;
  const on = showing();
  if (on.car) {
    state.view.render(pose, cs, {
      // In the units the app chose, else as kept.
      engine: Number.isFinite(torque) ? `Engine ${shownText(torque, "Nm")}` : "",
      primary: Number.isFinite(cs.speed) ? shownText(cs.speed, "km/h") : "",
      secondary: Number.isFinite(second) ? `xDrive ${shownText(second, "Nm")}` : "",
    });
    drawIncline($("#incline"), pose.pitch, pose.roll, state.view.shapes);
    drawGG($("#gg"), d, t);
  }
  timeline.draw(t);
  if (on.chart) chart.draw(t);
  $("#clock").textContent = formatTime(t, true);
  // The readout.
  // In the units the app chose (mph with miles).
  $("#hud-speed").textContent = shownText(cs.speed, "km/h", 0, false);
  const speedUnit = shownUnit("km/h").unit;
  if ($("#hud-speed-unit").textContent !== speedUnit) $("#hud-speed-unit").textContent = speedUnit;
  // Whose speed it is: the more accurate of the car's own and the GPS's, or the one read.
  showSpeedFrom(Number.isFinite(cs.speed) ? cs.speedFrom : null, cs.speedBoth);
  for (const row of state.hud) {
    const v = at(d, row.channel.values, t);
    row.out.textContent = row.name === "RPM" ? fmt(v) : channelText(row.channel, v);
  }
  $("#hud-lap").hidden = !state.laps.length;
  if (state.laps.length) {
    if (lap) {
      $("#hud-lap-n").textContent = `Lap ${lap.n}/${state.laps.length}`;
      $("#hud-lap-time").textContent = formatTime(t - lap.start, true);
      // against the ghost when there is one, else the green lap.
      const dl = ghost ? ghost.seconds : delta(d, lap, state.ref, t);
      const el = $("#hud-delta");
      el.textContent = ghost ? ghostText(ghost) : Number.isFinite(dl) ? `${dl >= 0 ? "+" : "−"}${Math.abs(dl).toFixed(2)} s on lap ${state.ref.n}` : "";
      el.className = `delta ${dl < 0 ? "gain" : dl > 0 ? "loss" : ""}`;
    } else {
      const done = state.laps.filter((l) => l.end <= t).at(-1);
      $("#hud-lap-n").textContent = done ? `Lap ${done.n}` : "Out lap";
      $("#hud-lap-time").textContent = done ? formatTime(done.time, true) : formatTime(t, true);
      $("#hud-delta").textContent = "";
    }
    for (const row of document.querySelectorAll("#laps tr[data-lap]")) row.classList.toggle("current", lap && +row.dataset.lap === lap.n);
  }
  if (on.values) updateValues(t);
}

/**
 * The readout's mark beside km/h: CAR or GPS (`from`), or none with no speed to show; its tip says why:
 * the more accurate of the two here (`both`), else the only one read.
 */
const SPEED_FROM = {
  car: ["CAR", "The car's own speed, as read from it", "The car's own speed: more accurate here than the GPS's"],
  gps: ["GPS", "The GPS's speed: the car's own wasn't read here", "The GPS's speed: more accurate here than the car's own"],
};
function showSpeedFrom(from, both = false) {
  const el = $("#hud-speed-from");
  const key = `${from}${both ? " both" : ""}`;
  if (el.dataset.from === key) return;
  el.dataset.from = key;
  el.hidden = !SPEED_FROM[from];
  if (SPEED_FROM[from]) [el.textContent, el.title] = [SPEED_FROM[from][0], SPEED_FROM[from][both ? 2 : 1]];
}

// MARK: the readout's size

/** Tapped in turn (the box or its button): the whole readout, the speed only, then hidden behind the button.
 *  Kept in this browser. The button's words for what a tap does next. */
const READOUT = {
  full: "Show the speed only",
  speed: "Hide the readout",
  none: "Show the readout",
};
const READOUT_SIZES = Object.keys(READOUT);

function setReadout(size, keep = true) {
  if (!READOUT[size]) size = "full";
  $("#hud").dataset.size = size;
  $("#hud-size").setAttribute("aria-label", READOUT[size]);
  $("#hud-size").title = READOUT[size];
  if (keep) remember("replayReadout", size);
}

function nextReadout() {
  const size = $("#hud").dataset.size;
  setReadout(READOUT_SIZES[(READOUT_SIZES.indexOf(size) + 1) % READOUT_SIZES.length]);
}

// MARK: the map's credits

/** With the imagery's credits open over the bottom of the map, the camera buttons and the scale bar go up over
 *  them (CSS --credits-lift), where they'd meet; folded, they're back. */
function liftForCredits() {
  const stage = $(".stage"), box = state.map?.openCredits();
  let lift = 0;
  if (box) {
    const credits = box.getBoundingClientRect(), bottom = stage.getBoundingClientRect().bottom;
    const left = [$("#map-tools"), $("#map .maplibregl-ctrl-bottom-left")]
      .map((el) => el?.getBoundingClientRect().right ?? 0);
    if (credits.left < Math.max(...left) + 6) lift = Math.max(0, Math.ceil(bottom - credits.top) - 4);
  }
  stage.style.setProperty("--credits-lift", `${lift}px`);
}

// MARK: side panels

let valuesAt = 0;
function updateValues(t) {
  const now = performance.now();
  if (now - valuesAt < 100 && (state.playing || state.scrubbing)) return; // ten times a second is plenty to read
  valuesAt = now;
  $("#values").innerHTML = valuesHtml(state.drive, t); // escaped: names, units and states come from the file
}

function fillLaps() {
  const laps = state.laps;
  const note = $("#laps-note");
  if (!state.line) note.textContent = "No laps: this drive doesn't pass the same place twice. To time from a place, play to it and choose Start/finish here.";
  else if (!laps.length) note.textContent = "The start/finish line is set, but the drive doesn't cross it twice going the same way.";
  else note.textContent = `${laps.length} lap${laps.length > 1 ? "s" : ""} from the dashed line on the map. Click one to watch it; the delta is against the green one.`;
  const best = laps.find((l) => l.best);
  $("#laps").innerHTML = laps.length ? `<tr><th>Lap</th><th class="num">Time</th><th class="num">Gap</th><th class="num">Top</th></tr>` + laps.map((l) =>
    `<tr data-lap="${l.n}" class="${l.best ? "best" : ""}"><td>${l.n}</td><td class="num">${formatTime(l.time, 2)}</td>`
    + `<td class="num">${best && !l.best ? `+${(l.time - best.time).toFixed(2)}` : ""}</td><td class="num">${shownText(l.maxSpeed * 3.6, "km/h")}</td></tr>`).join("") : "";
}

const heightText = ({ min, max }) => (min <= max ? `${Math.round(min)}–${Math.round(max)} m` : "");

function fillInfo() {
  const d = state.drive, h = d.header, car = h.car || {};
  const m = d.mount;
  const logger = d.motionFrom === "logger";
  const upFrom = { level: "Level, set in the app", parked: "gravity while parked", preset: "how the iPhone was mounted",
    logger: "the logger's, as the app learnt it", rest: "the logger's gravity while parked", average: "the logger's gravity over the drive" }[m.upFrom];
  const fwdFrom = { drive: `learnt from the ${logger ? `${m.from === "GPS" ? "GPS speed" : "car's speed"} against the logger` : "drive"} (fit ${(m.confidence * 100).toFixed(0)}%)`,
    phone: "as the app learnt it", preset: logger ? "the logger's usual mount (not learnt)" : "how the iPhone was mounted",
    logger: `the logger's, as the app learnt it${m.from ? ` from the ${m.from === "GPS" ? "GPS speed" : "car's speed"}` : ""}` }[m.forwardFrom];
  let maxSpeed = 0, maxLat = 0, maxPitch = 0, maxRoll = 0;
  for (let i = 0; i < d.n; i++) {
    maxSpeed = Math.max(maxSpeed, d.speed[i]); maxLat = Math.max(maxLat, Math.abs(d.latG[i]));
    maxPitch = Math.max(maxPitch, Math.abs(d.pitch[i])); maxRoll = Math.max(maxRoll, Math.abs(d.roll[i]));
  }
  const items = [
    ["Name", h.name], ["Started", d.started?.toLocaleString()], ["Time", formatTime(d.duration)],
    ["Distance", shownText(d.dist[d.n - 1] / 1000, "km", 2)], ["Top speed", shownText(maxSpeed * 3.6, "km/h")],
    ["Height", heightText(extent(d.alt))], // not Math.min(...d.alt): past ~83 minutes that throws
    ...(d.fuel ? [["Fuel used", `${d.fuel.litres.toFixed(d.fuel.litres < 1 ? 2 : 1)} l, the engine's count`],
      ["Economy", d.fuel.km >= 0.1 ? shownText(d.fuel.litres / d.fuel.km * 100, "l/100 km", 1) : "—"]] : []),
    ...(d.hasMotion ? [["Most pitch", `${maxPitch.toFixed(1)}°`], ["Most roll", `${maxRoll.toFixed(1)}°`], ["Cornering", `${maxLat.toFixed(2)} g`]] : []),
    ["Car", [car.model, car.name].filter(Boolean).join(", ") || "—"],
    ["Paint", car.paint ? `${PAINTS[car.paint]?.[0] || "code"} (${car.paint})` : ""],
    ["xDrive", { rear: "to the rear axle (a clutch)", front: "to the front axle (a transfer case)", none: "none" }[state.xdrive] || "—"],
    ["Car values", d.channels.length ? `${d.channels.length}, ${d.raw.car.length.toLocaleString()} readings` : "none"],
    ["GPS fixes", `${d.raw.gps.length.toLocaleString()}${d.gpsLag ? `, ${d.gpsLag.toFixed(1)} s late (taken off)` : ""}${d.header.gps?.note ? `. ${d.header.gps.note}` : ""}`], ["Motion", logger ? `${d.raw.acc.length.toLocaleString()} readings of the logger's accelerometer (no gyro: turns from the GPS)` : d.hasMotion ? `${d.raw.motion.length.toLocaleString()} readings` : "none"],
    ...(d.gpsDrops.length ? [["GPS left out", `${d.gpsDrops.reduce((k, g) => k + (g.n || 0), 0).toLocaleString()} of the logger's fixes in ${d.gpsDrops.length} stretch${d.gpsDrops.length > 1 ? "es" : ""} (marked amber under the timeline): ${[...new Set(d.gpsDrops.map((g) => g.why))].join("; ")}`]] : []),
    ["Up", upFrom], ["Forward", fwdFrom],
    ...(d.byName["xDrive (est.)"] ? [["xDrive (est.)", `from ${d.figures.chassis ? `the ${d.figures.chassis}'s` : "typical"} figures: ${d.figures.mass.toLocaleString()} kg, ${Math.round(d.figures.front * 100)}% on the front axle, ${Math.round(d.figures.radius * 1000)} mm wheels`]] : []),
    ["Recorded by", `Boostbook ${h.app || ""}${h.simulated ? " (simulator)" : ""}`],
    ...d.notes.map((n) => [formatTime(n.t), n.text]),
  ];
  $("#info").innerHTML = items.filter(([, v]) => v).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
}

/** The motion the 3D car and the instruments take, the logger's or the iPhone's. */
function applyMotionSource() {
  const d = state.drive, src = d?.motionSources?.[$("#motion-src").value];
  if (src) Object.assign(d, src);
  state.dirty = true;
}

function fillColourBy() {
  const d = state.drive, sel = $("#colour-by");
  const prev = sel.value || "GPS speed";
  sel.innerHTML = COLOUR_BY.filter((n) => d.byName[n]).map((n) => `<option>${n}</option>`).join("");
  sel.value = d.byName[prev] ? prev : "GPS speed";
}

function colourTrack() {
  const d = state.drive, c = d.byName[$("#colour-by").value];
  if (!c) return;
  let lo = Infinity, hi = -Infinity;
  for (const v of c.values) if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  if (c.min < 0 && c.max > 0) { const m = Math.max(-lo, hi); lo = -m; hi = m; }
  state.map.setTrack(d, c.values, lo, hi);
}

// MARK: the chart's values

/** Text from the drive's file, safe in HTML. */

/** The chart's values: chips for those on it (tap one to take it off) after the Values button, which opens the
 *  picker of every value the drive has, in its groups. At most MAX_LINES; kept for each car (chartpick.js). */
function fillChips() {
  const d = state.drive;
  state.chartKey = chartKey(d.header.car);
  setChart(firstChart(d, recall(state.chartKey), recall("replayChart")), false);
}

/** Charts `names` (and keeps them for the car, `keep`), and redraws the chips. */
function setChart(names, keep = true) {
  chart.names = names.filter((n) => state.drive.byName[n]).slice(0, MAX_LINES);
  if (keep) remember(state.chartKey, chart.names);
  // Names, as the picker lists them: one box for two channels of one name.
  const all = new Set([...state.drive.phone, ...state.drive.channels].map((c) => c.name)).size;
  const button = `<button class="chip pick" id="chart-pick" aria-haspopup="dialog" title="Choose the values to chart">`
    + `<svg class="ico"><use href="#i-sliders"/></svg>Values<span class="n">${chart.names.length}/${all}</span></button>`;
  $("#chips").innerHTML = button + chart.names.map((n) => `<span class="chip on" role="button" tabindex="0" `
    + `aria-label="${esc(n)}: take it off the chart" title="Take it off the chart" data-name="${esc(n)}">${esc(n)}</span>`).join("");
  tintChips();
  if ($("#picker").open) markPicker();
  state.dirty = true;
}

/** Each chosen value's chip (and its row in the picker) in its lane's colour, so the two can be matched up. */
function tintChips() {
  for (const el of document.querySelectorAll("#chips .chip[data-name], #picker-list .pick")) {
    const k = chart.names.indexOf(el.dataset.name);
    el.style.setProperty("--tint", k < 0 ? "" : `var(--series-${(k % SERIES) + 1})`);
  }
}

function openPicker() {
  $("#picker-search").value = "";
  pickerNote("");
  fillPicker();
  $("#picker").showModal();
  $("#picker-list").scrollTop = 0;
  // A long list: find a value by typing (not on a phone, whose keyboard would cover the list).
  if (!$("#picker-search").hidden && !matchMedia("(pointer: coarse)").matches) $("#picker-search").focus();
  else $("#picker-done").focus();
}

/** The picker's list: the drive's values in their groups, each group with All and None; those the search finds. */
function fillPicker() {
  const groups = chartGroups(state.drive), query = $("#picker-search").value;
  $("#picker-search").hidden = groups.reduce((k, g) => k + g.names.length, 0) <= MAX_LINES;
  const html = [];
  for (const { group, names } of groups) {
    const found = names.filter((n) => matches(n, group, query));
    if (!found.length) continue;
    html.push(`<section class="pick-group"><header><h3>${esc(group)}</h3>`
      + `<button class="ghost small" data-all="${esc(group)}" aria-label="All of ${esc(group)}">All</button>`
      + `<button class="ghost small" data-none="${esc(group)}" aria-label="None of ${esc(group)}">None</button></header>`);
    for (const n of found) {
      const unit = state.drive.byName[n]?.unit;
      html.push(`<label class="pick" data-name="${esc(n)}"><input type="checkbox" data-name="${esc(n)}">`
        + `<span class="swatch"></span><span class="name">${esc(n)}</span><small>${unit && unit !== "state" ? esc(unit) : ""}</small></label>`);
    }
    html.push("</section>");
  }
  $("#picker-list").innerHTML = html.join("")
    || `<p class="muted small">${query.trim() ? `No value has “${esc(query)}” in its name.` : "This drive has no values to chart."}</p>`;
  markPicker();
}

/** The picker's boxes ticked for the values charted; the rest can't be ticked while the chart is full. */
function markPicker() {
  const full = chart.names.length >= MAX_LINES;
  for (const box of document.querySelectorAll("#picker-list input[data-name]")) {
    const on = chart.names.includes(box.dataset.name);
    box.checked = on;
    box.disabled = full && !on;
    box.closest(".pick").classList.toggle("on", on);
  }
  $("#picker-count").textContent = `${chart.names.length} of ${MAX_LINES} at most`;
  if (!full) pickerNote("");
  else if (!$("#picker-note").textContent) pickerNote(`${MAX_LINES} lines at most at once: take one off to add another.`);
  tintChips();
}

function pickerNote(text) {
  $("#picker-note").textContent = text;
  $("#picker-note").hidden = !text;
}

/** Adds `names` to the chart, as many as fit, and says how many didn't (`what`: whose they are). */
function addToChart(names, what) {
  const { names: next, left } = addNames(chart.names, names);
  pickerNote(left ? `${MAX_LINES} lines at most at once: ${left} ${what} didn't fit. Take some off to add them.` : "");
  setChart(next);
}

function toggleChip(el) {
  const n = el.dataset.name;
  if (chart.names.includes(n)) setChart(chart.names.filter((x) => x !== n));
  else addToChart([n], `(${n})`);
}

function markMode(mode) {
  for (const b of document.querySelectorAll(".seg button")) b.classList.toggle("on", b.dataset.mode === mode);
}

function setMode(mode) {
  state.mode = mode;
  remember("replayCamera", mode);
  if (!state.map) return;
  if (mode === "fit") { state.map.setMode("free"); state.map.fit(state.drive); markMode("fit"); return; }
  state.map.setMode(mode);
  markMode(mode);
  state.dirty = true;
}

function download(content, name, type) {
  const url = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const fileName = () => (state.drive.header.name || "drive").replace(/[\\/:*?"<>|]+/g, "-");

// MARK: wiring

for (const name of Object.keys(LAYOUT)) if (layout[name]) setLayout(name, layout[name]);
splitter($("#split-side"), "--side-w", false, (e, s) => s.px + (s.x - e.clientX));
splitter($("#split-chart"), "--chart-h", true, (e, s) => s.px + (s.y - e.clientY));
splitter($("#split-car"), "--car-h", true, (e, s) => s.px + (e.clientY - s.y));
window.addEventListener("resize", () => { for (const name of Object.keys(layout)) setLayout(name, layout[name]); });

$("#car-pick-btn").addEventListener("click", () => openCarList($("#car-list").hidden));
$("#car-pick-btn").addEventListener("keydown", (e) => { if (e.key === "ArrowDown") { e.preventDefault(); openCarList(); } });
$("#car-list").addEventListener("click", (e) => pickCar(e.target.closest("li")));
$("#car-list").addEventListener("keydown", (e) => {
  const li = e.target.closest("li");
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    (e.key === "ArrowDown" ? li?.nextElementSibling : li?.previousElementSibling)?.focus();
  } else if (e.key === "Home" || e.key === "End") {
    e.preventDefault();
    $("#car-list")[e.key === "Home" ? "firstElementChild" : "lastElementChild"].focus();
  } else if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    pickCar(li);
  } else if (e.key === "Escape" || e.key === "Tab") {
    openCarList(false);
    if (e.key === "Escape") $("#car-pick-btn").focus();
  }
});
document.addEventListener("pointerdown", (e) => { if (!$("#car-list").hidden && !e.target.closest("#car-pick")) openCarList(false); });

const timeline = new Timeline($("#timeline"), seek, scrub);
const chart = new StripChart($("#chart"), seek, scrub);
chart.window = +$("#window").value;

for (const [id, b] of Object.entries(BASEMAPS)) $("#basemap").add(new Option(b.label, id));
try { const saved = localStorage.getItem("replayBasemap"); if (saved && BASEMAPS[saved]) $("#basemap").value = saved; } catch { /* storage blocked */ }

for (const input of ["#open", "#open2"]) {
  $(input).addEventListener("change", (e) => { const f = e.target.files[0]; if (f) open(f, f.name); e.target.value = ""; });
}
const sample = async () => {
  const res = await fetch(asset("sample-drive.bblog.gz"));
  if (!res.ok) { $("#load-error").textContent = "The sample drive is missing."; $("#load-error").hidden = false; return; }
  await open(await res.arrayBuffer(), "Sample drive");
  play();
};
$("#sample").addEventListener("click", sample);
$("#sample2").addEventListener("click", sample);
document.addEventListener("dragover", (e) => { e.preventDefault(); document.body.classList.add("dragging"); });
document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) document.body.classList.remove("dragging"); });
document.addEventListener("drop", (e) => {
  e.preventDefault();
  document.body.classList.remove("dragging");
  const f = e.dataTransfer.files[0];
  if (f) open(f, f.name);
});

$("#play").addEventListener("click", () => (state.playing ? pause() : play()));
$("#back").addEventListener("click", () => seek(state.t - 5));
$("#fwd").addEventListener("click", () => seek(state.t + 5));
$("#rate").addEventListener("change", (e) => { state.rate = +e.target.value; });
/** Keys 1-5: 1×, 2×, 4×, 8×, 16×. */
function setRate(rate) {
  $("#rate").value = String(rate);
  state.rate = rate;
}
$("#window").addEventListener("change", (e) => { chart.window = +e.target.value; state.dirty = true; });
$("#xray").addEventListener("change", (e) => { state.view?.setXray(e.target.checked); state.dirty = true; });
for (const b of document.querySelectorAll(".seg button")) b.addEventListener("click", () => setMode(b.dataset.mode));
$("#basemap").addEventListener("change", (e) => {
  state.map?.setBasemap(e.target.value);
  try { localStorage.setItem("replayBasemap", e.target.value); } catch { /* storage blocked */ }
});
$("#colour-by").addEventListener("change", colourTrack);
$("#tracks").addEventListener("change", (e) => {
  if (state.mapReady) state.map.setSourceTracks(state.drive?.tracks, e.target.value === "both");
  try { localStorage.setItem("replayTracks", e.target.value); } catch { /* storage blocked */ }
});
try { if (localStorage.getItem("replayTracks") === "both") $("#tracks").value = "both"; } catch { /* storage blocked */ }
$("#motion-src").addEventListener("change", applyMotionSource);
$("#exaggeration").addEventListener("input", (e) => {
  $("#exaggeration-value").textContent = `${e.target.value}×`;
  state.map?.setExaggeration(+e.target.value);
  state.dirty = true;
});
$("#chips").addEventListener("click", (e) => {
  if (e.target.closest("#chart-pick")) openPicker();
  else if (e.target.dataset.name) toggleChip(e.target);
});
$("#chips").addEventListener("keydown", (e) => { if ((e.key === " " || e.key === "Enter") && e.target.dataset.name) { e.preventDefault(); toggleChip(e.target); } });
$("#picker-list").addEventListener("change", (e) => { if (e.target.dataset.name) toggleChip(e.target); });
$("#picker-list").addEventListener("click", (e) => {
  const all = e.target.closest("[data-all]")?.dataset.all, none = e.target.closest("[data-none]")?.dataset.none;
  const group = chartGroups(state.drive).find((g) => g.group === (all ?? none));
  if (!group) return;
  // Those the search found.
  const names = group.names.filter((n) => matches(n, group.group, $("#picker-search").value));
  if (all !== undefined) addToChart(names, `of ${group.group}'s`);
  else { pickerNote(""); setChart(chart.names.filter((n) => !names.includes(n))); }
});
$("#picker-search").addEventListener("input", fillPicker);
$("#picker-none").addEventListener("click", () => { pickerNote(""); setChart([]); });
$("#picker-usual").addEventListener("click", () => { pickerNote(""); setChart(usualChart(state.drive)); });
// A click on the dim backdrop around it closes it, as Done does.
$("#picker").addEventListener("click", (e) => { if (e.target === $("#picker")) $("#picker").close(); });
// The button's click (a tap, Enter or the space bar) comes here too.
$("#hud").addEventListener("click", (e) => {
  nextReadout();
  // A mouse click leaves the page's keys (space, arrows) to playback; a key press keeps the focus for the keyboard.
  if (e.detail > 0) document.activeElement?.closest?.("#hud") && document.activeElement.blur();
});
for (const tab of document.querySelectorAll(".tabs button")) {
  tab.addEventListener("click", () => {
    selectTab(tab.dataset.tab);
    if (document.body.classList.contains("compact")) remember("replayPanel", tab.dataset.tab);
  });
}
$("#map-more").addEventListener("click", () => {
  const open = $("#map-tools").classList.toggle("open");
  $("#map-more").setAttribute("aria-expanded", open);
});
$("#laps").addEventListener("click", (e) => {
  const row = e.target.closest("tr[data-lap]");
  const lap = row && state.laps.find((l) => l.n === +row.dataset.lap);
  if (lap) { seek(lap.start); play(); }
});
$("#set-line").addEventListener("click", () => {
  const d = state.drive, t = state.t;
  state.line = { x: at(d, d.x, t), y: at(d, d.y, t), heading: headingAt(d, t) };
  setLaps();
});
$("#ghost").addEventListener("change", (e) => { state.ghostChoice = e.target.value || ""; state.dirty = true; });
$("#ghost-open").addEventListener("change", (e) => { if (e.target.files[0]) openGhost(e.target.files[0]); e.target.value = ""; });
$("#auto-line").addEventListener("click", () => { state.line = findStartLine(state.drive); setLaps(); });
$("#no-line").addEventListener("click", () => { state.line = null; setLaps(); });
$("#export-kml").addEventListener("click", () => download(toKml(state.drive, { laps: state.laps }), `${fileName()}.kml`, "application/vnd.google-earth.kml+xml"));
$("#export-csv").addEventListener("click", () => download(toCsv(state.drive), `${fileName()}.csv`, "text/csv"));
// The drive log, gzipped as the Logger tab shares it: a .BLR's, converted, opens anywhere a .bblog does.
$("#export-bblog").addEventListener("click", async () => {
  download(await exportLog(await state.drive.kept, state.drive.keptName), `${fileName()}.bblog.gz`);
});

document.addEventListener("keydown", (e) => {
  if (!state.drive || e.target.closest("input, select, textarea, #car-pick, #hud, dialog")) return;
  const k = e.key;
  if (k === " ") { e.preventDefault(); state.playing ? pause() : play(); }
  else if (k === "ArrowLeft") seek(state.t - (e.shiftKey ? 1 : 5));
  else if (k === "ArrowRight") seek(state.t + (e.shiftKey ? 1 : 5));
  else if (k === "Home") seek(0);
  else if (k === "End") seek(state.drive.duration);
  else if (k === "c") setMode("chase");
  else if (k === "t") setMode("top");
  else if (k === "f") setMode("free");
  else if (k === "w") setMode("fit");
  else if (k >= "1" && k <= "5" && !e.metaKey && !e.ctrlKey && !e.altKey) setRate([1, 2, 4, 8, 16][k - 1]);
  else if (k === "[" || k === "]") {
    const sel = $("#rate"), i = sel.selectedIndex + (k === "]" ? 1 : -1);
    if (i >= 0 && i < sel.options.length) { sel.selectedIndex = i; state.rate = +sel.value; }
  }
});
window.addEventListener("resize", () => { fitLayout(); liftForCredits(); state.dirty = true; });
COMPACT.addEventListener("change", fitLayout);
$(".side").dataset.tab = "values";
setReadout(recall("replayReadout"), false);
document.body.classList.toggle("embedded", EMBEDDED);
fitLayout();
// The canvases' text is in the page's fonts: draw again once they're in.
document.fonts?.ready.then(() => { timeline.cache = null; state.dirty = true; });

requestAnimationFrame(frame);
// Links that stay: /replay/?demo=panorama (and the older ?sample) open the sample at once. The
// hosted page opens with it playing; ?demo=none shows the page to drop a drive on instead.
const DEMOS = { panorama: "sample-drive.bblog.gz" };
const query = new URLSearchParams(location.search);
// a drive shared from the app as a link: /replay/?share=<id>, fetched from the server beside the page.
const share = query.get("share");
if (share !== null) openShare(share);
// The app opens what it wants itself.
else if (query.has("sample") || DEMOS[query.get("demo")] || (HOSTED && !EMBEDDED && query.get("demo") !== "none")) sample();
// The hosted page has only this page: no service history (it needs the car), no video overlay yet.
if (HOSTED) document.querySelector(".pages")?.remove();

/** A shared drive: fetched from Boostbook's server, or why not in the page's words. */
async function openShare(id) {
  $("#load-error").hidden = true;
  if (!SHARE_ID.test(id)) { showLoadError("That isn't a whole Boostbook share link: check it was copied in full."); return; }
  let r;
  try { r = await fetch(shareApi(id), { cache: "no-store" }); } catch { showLoadError("The shared drive couldn't be fetched: check the connection and try again."); return; }
  if (r.status === 404) { showLoadError("This shared drive isn't there: it was deleted, or the link is wrong."); return; }
  if (!r.ok) { showLoadError("The shared drive couldn't be fetched just now. Try again later."); return; }
  await open(await r.arrayBuffer(), "Shared drive");
}

function showLoadError(message) {
  $("#empty").hidden = false; $("#player").hidden = true;
  $("#load-error").textContent = message;
  $("#load-error").hidden = false;
}

/** A drive's export as text, for an app to save and share (a web view doesn't download):
 *  "kml" (Google Earth) or "csv". */
function exportText(kind) {
  if (!state.drive) return null;
  return kind === "kml" ? toKml(state.drive, { laps: state.laps }) : kind === "csv" ? toCsv(state.drive) : null;
}

// For the tests and the apps (the Mac's and the iPhone's web views): the state, and the log functions.
window.replay = { state, chart, open, openShare, seek, play, pause, sample, exportText };
