// The units Drive Replay shows its values in (bmw-service-manager). Drives keep the SI units the car gives
// (bar, °C, km/h, Nm, l/100 km); this turns a value into the chosen unit only to show it. The iOS app sets
// `globalThis.BOOSTBOOK_UNITS` to the units picked in its Settings > Units ({pressure: "bar" | "kPa" | "psi",
// temperature: "°C" | "°F", distance: "km" | "miles", economy: "l/100 km" | "mpg (UK)" | "mpg (US)",
// torque: "Nm" | "lb-ft"}); the web page, without it, shows the SI units. The same sums as Units.swift.

const KM_PER_MILE = 1.609344;
const PSI_PER_BAR = 14.503773773;
const LBFT_PER_NM = 0.737562149;
const MPG = { "mpg (UK)": 282.480936, "mpg (US)": 235.214583 };
const MOST_MPG = 999;

export const METRIC = { pressure: "bar", temperature: "°C", distance: "km", economy: "l/100 km", torque: "Nm" };

/** The units chosen: the app's, else the SI units. */
export function currentUnits() {
  return { ...METRIC, ...(globalThis.BOOSTBOOK_UNITS ?? {}) };
}

const same = (unit) => ({ unit, value: (v) => v, digitShift: 0 });
const scaled = (unit, k, digitShift = 0, offset = 0) => ({ unit, value: (v) => v * k + offset, digitShift });

/** How a value kept in `si` is shown: { unit, value(v), digitShift }. Units it doesn't know are shown as they are. */
export function shownUnit(si, units = currentUnits()) {
  switch (si) {
    case "bar":
      return units.pressure === "kPa" ? scaled("kPa", 100, -2) : units.pressure === "psi" ? scaled("psi", PSI_PER_BAR, -1) : same("bar");
    case "mbar":
      return units.pressure === "kPa" ? scaled("kPa", 0.1, 1) : units.pressure === "psi" ? scaled("psi", PSI_PER_BAR / 1000, 2) : same("mbar");
    case "kPa":
      return units.pressure === "bar" ? scaled("bar", 0.01, 2) : units.pressure === "psi" ? scaled("psi", PSI_PER_BAR / 100, 1) : same("kPa");
    case "°C":
      return units.temperature === "°F" ? scaled("°F", 1.8, 0, 32) : same("°C");
    case "km/h":
      return units.distance === "miles" ? scaled("mph", 1 / KM_PER_MILE) : same("km/h");
    case "km":
      return units.distance === "miles" ? scaled("mi", 1 / KM_PER_MILE) : same("km");
    case "Nm":
      return units.torque === "lb-ft" ? scaled("lb-ft", LBFT_PER_NM) : same("Nm");
    case "l/100 km": {
      const k = MPG[units.economy];
      return k ? { unit: "mpg", value: (v) => (v > k / MOST_MPG ? k / v : MOST_MPG), digitShift: 0 } : same("l/100 km");
    }
    default:
      return same(si ?? "");
  }
}

/** A value kept in `si` as text in the chosen unit: "18.0 psi". `digits` are the SI value's; the unit's shift them. */
export function shownText(v, si, digits = 0, unit = true, units = currentUnits()) {
  if (!Number.isFinite(v)) return "—";
  const s = shownUnit(si, units);
  const d = Math.min(Math.max(digits + s.digitShift, 0), 3);
  return `${s.value(v).toFixed(d)}${unit && s.unit ? ` ${s.unit}` : ""}`;
}
