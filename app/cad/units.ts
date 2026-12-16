import type { Units } from "./types.ts";

export const MM = 25.4;

function gcd(a: number, b: number) {
  while (b) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}
export function trimNum(n: number, dp: number) {
  let s = n.toFixed(dp);
  if (s.indexOf(".") >= 0) s = s.replace(/\.?0+$/, "");
  return s === "-0" || s === "" ? "0" : s;
}
export function isExact64(a: number) {
  return Math.abs(a * 64 - Math.round(a * 64)) < 1e-6;
}
/** 3.5 -> "3 1/2"; values that are not a clean 64th round to the nearest 16th and say so with ≈ */
export function inchText(v: number) {
  const a = Math.abs(v),
    exact = isExact64(a),
    den = exact ? 64 : 16;
  const n = Math.round(a * den);
  if (n === 0) return exact ? "0" : "≈0";
  const whole = Math.floor(n / den),
    num = n - whole * den;
  let out = String(whole);
  if (num) {
    const g = gcd(num, den);
    out = (whole ? whole + " " : "") + num / g + "/" + den / g;
  }
  return (exact ? "" : "≈") + (v < 0 ? "-" : "") + out;
}
export function mmText(v: number) {
  const m = v * MM,
    r = Math.round(m * 10) / 10;
  return (Math.abs(m - r) < 1e-4 ? "" : "≈") + trimNum(r, 1);
}
/** A length without its unit, in the drawing's units. */
export const bare = (v: number, units: Units) => (units === "mm" ? mmText(v) : inchText(v));
/** A length with its unit: 3 1/2″ or 89 mm. */
export const fmtLen = (v: number, units: Units) => (units === "mm" ? mmText(v) + " mm" : inchText(v) + "″");
/** A length as typed into a field: fractions when they are exact, decimals otherwise. */
export function fmtField(v: number, units: Units) {
  if (units === "mm") return trimNum(v * MM, 2);
  return isExact64(Math.abs(v)) ? inchText(v) : trimNum(v, 4);
}
export const fmtAng = (d: number) => trimNum(d, 1) + "°";
/** A plain number in the drawing's units, for machine-readable output. */
export const toUnits = (v: number, units: Units) => +(units === "mm" ? v * MM : v).toFixed(4);

function parseMixed(t: string) {
  t = t.trim();
  let m;
  if ((m = /^(\d+)[\s-]+(\d+)\s*\/\s*(\d+)$/.exec(t))) return +m[1] + +m[2] / +m[3];
  if ((m = /^(\d+)\s*\/\s*(\d+)$/.exec(t))) return +m[1] / +m[2];
  if (/^(\d+\.?\d*|\.\d+)$/.test(t)) return parseFloat(t);
  return NaN;
}
/** Accepts 36, 36.5, 3 1/2, 3-1/2, 3', 3' 2 1/2", 5ft 3in, 900mm, 90 cm, 1.2m. Returns inches or NaN. */
export function parseLen(input: unknown, units: Units): number {
  if (typeof input === "number") return Number.isFinite(input) ? (units === "mm" ? input / MM : input) : NaN;
  let s = String(input == null ? "" : input)
    .toLowerCase()
    .replace(/[≈~]/g, "")
    .replace(/[″“”]/g, '"')
    .replace(/[′‘’]/g, "'")
    .replace(/''/g, '"')
    .trim();
  if (!s) return NaN;
  let sign = 1;
  if (s[0] === "-" || s[0] === "−") {
    sign = -1;
    s = s.slice(1).trim();
  } else if (s[0] === "+") s = s.slice(1).trim();
  let m, v: number;
  if ((m = /^(\d+\.?\d*|\.\d+)\s*(mm|cm|m)$/.exec(s))) v = (parseFloat(m[1]) * { mm: 1, cm: 10, m: 1000 }[m[2] as "mm"]) / MM;
  else if ((m = /^(.+?)\s*(?:'|ft|feet|foot)\s*(.*)$/.exec(s))) {
    const rest = m[2]
      .replace(/\s*(?:"|in|inch|inches)$/, "")
      .replace(/^-/, "")
      .trim();
    v = parseMixed(m[1]) * 12 + (rest ? parseMixed(rest) : 0);
  } else if ((m = /^(.+?)\s*(?:"|in|inch|inches)$/.exec(s))) v = parseMixed(m[1]);
  else {
    v = parseMixed(s);
    if (units === "mm") v /= MM;
  }
  v *= sign;
  return Number.isFinite(v) ? v : NaN;
}

/** Grid: [minor, major] pairs; the first whose minor lines are at least 9px apart is drawn. */
export const GRID_IN: [number, number][] = [
  [1 / 16, 1], [1 / 8, 1], [1 / 4, 1], [1 / 2, 6], [1, 12], [2, 12], [6, 24], [12, 48], [24, 96], [48, 192], [96, 384],
];
export const GRID_MM: [number, number][] = (
  [
    [0.5, 5], [1, 10], [2, 10], [5, 50], [10, 100], [20, 100], [50, 500], [100, 1000], [200, 1000], [500, 5000], [1000, 10000],
  ] as [number, number][]
).map(([a, b]) => [a / MM, b / MM]);
