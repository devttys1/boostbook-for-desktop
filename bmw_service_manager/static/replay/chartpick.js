// Drive Replay's chart: which values it draws, picked from a list grouped as the Values tab groups them,
// at most MAX_LINES at once, and kept for each car.

/** The most lines the chart draws at once: past this, a phone's lanes are too thin to read. */
export const MAX_LINES = 12;

/** What the chart shows first: the driving values the drive has. */
const USUAL = ["GPS speed", "Speed", "RPM", "Pedal", "Rear axle", "Front axle", "xDrive (est.)", "Sideways g", "Pitch", "Roll", "Height"];

/** The usual values for `drive`: its own of USUAL (the car's speed rather than the GPS's), six of them. */
export function usualChart(drive) {
  let names = USUAL.filter((n) => drive.byName[n]);
  if (names.includes("Speed")) names = names.filter((n) => n !== "GPS speed");
  return names.slice(0, 6);
}

/** The drive's values in the Values tab's order, in its groups (Engine, Chassis, iPhone…): [{ group, names }]. */
export function chartGroups(drive) {
  const groups = new Map();
  for (const c of [...drive.phone, ...drive.channels]) {
    const group = c.group || "Other";
    if (!groups.has(group)) groups.set(group, []);
    if (!groups.get(group).includes(c.name)) groups.get(group).push(c.name);
  }
  return [...groups].map(([group, names]) => ({ group, names }));
}

/** `chosen` with `names` added in turn, at most `max` in all: { names, left }, `left` those that didn't fit. */
export function addNames(chosen, names, max = MAX_LINES) {
  const out = [...chosen];
  let left = 0;
  for (const n of names) {
    if (out.includes(n)) continue;
    if (out.length >= max) left++;
    else out.push(n);
  }
  return { names: out, left };
}

/** Where a car's choice is kept (localStorage): by its name and model in the log. Drives with neither share one. */
export function chartKey(car) {
  return `replayChart:${[car?.name, car?.model].filter(Boolean).join(" · ")}`;
}

/** The chart to start a drive with: the choice kept for its car (`kept`), else the last one made on any car
 *  (`last`, before choices were kept per car), else the usual; only the values this drive has, at most MAX_LINES. */
export function firstChart(drive, kept, last) {
  const has = (list) => (Array.isArray(list) ? list.filter((n) => drive.byName[n]).slice(0, MAX_LINES) : []);
  // None chosen on this car: none it stays.
  if (Array.isArray(kept) && (has(kept).length || !kept.length)) return has(kept);
  if (has(last).length) return has(last);
  return usualChart(drive);
}

/** True when every word of `query` is in the value's name or its group, in any case. */
export function matches(name, group, query) {
  const text = `${name} ${group}`.toLowerCase();
  return String(query || "").toLowerCase().split(/\s+/).filter(Boolean).every((w) => text.includes(w));
}
