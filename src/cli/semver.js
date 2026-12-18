/**
 * Just enough semver for `app-kit check`: comparing exact versions, and reading an `engines.node`
 * range as the versions it admits. Ranges cover npm's comparators (`>=`, `>`, `<=`, `<`, `=`),
 * `^`, `~`, `x`/`*` wildcards, hyphen ranges and `||`; anything else, a prerelease among it, is
 * refused as unreadable.
 */

/** @typedef {[number, number, number]} Version */
/** @typedef {{ v: Version, incl: boolean } | null} Bound null is unbounded. */
/** @typedef {{ lo: Bound, hi: Bound }} Interval */

const EXACT = /^v?(\d+)\.(\d+)\.(\d+)$/;

/**
 * @param {string} text
 * @returns {Version | null}
 */
export function parseVersion(text) {
  const m = EXACT.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * @param {Version} a
 * @param {Version} b
 */
export function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

/** npm admits prereleases near a comparator that names one; this reader does not model that. */
const PARTIAL = /^v?(0|[1-9]\d*|[xX*])(?:\.(0|[1-9]\d*|[xX*]))?(?:\.(0|[1-9]\d*|[xX*]))?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * A version with its missing or wildcard parts, `22` and `22.x` alike.
 * @param {string} text
 * @returns {{ parts: number[] } | null} parts holds only the given leading numbers.
 */
function parsePartial(text) {
  const m = PARTIAL.exec(text);
  if (!m) return null;
  const parts = [];
  for (const p of [m[1], m[2], m[3]]) {
    if (p === undefined || /^[xX*]$/.test(p)) break;
    parts.push(Number(p));
  }
  return { parts };
}

/** @param {number[]} parts */
const floor = (parts) => /** @type {Version} */ ([parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0]);

/**
 * The first version past every version the partial names: `22` → 23.0.0, `22.4` → 22.5.0.
 * @param {number[]} parts
 * @returns {Version}
 */
function ceiling(parts) {
  if (parts.length === 1) return [parts[0] + 1, 0, 0];
  if (parts.length === 2) return [parts[0], parts[1] + 1, 0];
  return [parts[0], parts[1], parts[2] + 1];
}

/**
 * @param {string} op
 * @param {number[]} parts
 * @returns {Interval}
 */
function comparator(op, parts) {
  const all = { lo: null, hi: null };
  if (parts.length === 0) {
    return op === "<" || op === ">" ? { lo: { v: [0, 0, 0], incl: false }, hi: { v: [0, 0, 0], incl: false } } : all;
  }
  const full = parts.length === 3;
  switch (op) {
    case ">=":
      return { lo: { v: floor(parts), incl: true }, hi: null };
    case ">":
      return full ? { lo: { v: floor(parts), incl: false }, hi: null } : { lo: { v: ceiling(parts), incl: true }, hi: null };
    case "<":
      return { lo: null, hi: { v: floor(parts), incl: false } };
    case "<=":
      return full ? { lo: null, hi: { v: floor(parts), incl: true } } : { lo: null, hi: { v: ceiling(parts), incl: false } };
    case "^": {
      const i = parts[0] !== 0 || parts.length === 1 ? 0 : parts[1] !== 0 || parts.length === 2 ? 1 : 2;
      return { lo: { v: floor(parts), incl: true }, hi: { v: ceiling(parts.slice(0, i + 1)), incl: false } };
    }
    case "~":
      return { lo: { v: floor(parts), incl: true }, hi: { v: ceiling(parts.slice(0, Math.min(parts.length, 2))), incl: false } };
    default:
      return full
        ? { lo: { v: floor(parts), incl: true }, hi: { v: floor(parts), incl: true } }
        : { lo: { v: floor(parts), incl: true }, hi: { v: ceiling(parts), incl: false } };
  }
}

/**
 * @param {Interval} a
 * @param {Interval} b
 * @returns {Interval}
 */
function intersect(a, b) {
  const pick = (x, y, sign) => {
    if (!x) return y;
    if (!y) return x;
    const c = compareVersions(x.v, y.v);
    if (c === 0) return { v: x.v, incl: x.incl && y.incl };
    return c * sign > 0 ? x : y;
  };
  return { lo: pick(a.lo, b.lo, 1), hi: pick(a.hi, b.hi, -1) };
}

/**
 * Whether an interval admits no release. An exclusive lower bound starts at the next patch, so
 * `>22.0.0 <22.0.1` is empty.
 * @param {Interval} r
 */
function isEmpty(r) {
  if (!r.hi) return false;
  /** @type {Version} */
  let first = [0, 0, 0];
  if (r.lo) first = r.lo.incl ? r.lo.v : [r.lo.v[0], r.lo.v[1], r.lo.v[2] + 1];
  const c = compareVersions(first, r.hi.v);
  return c > 0 || (c === 0 && !r.hi.incl);
}

/**
 * The versions a range admits, one interval per `||` alternative that admits any.
 * @param {string} range
 * @returns {Interval[] | null} null when the range is not one this reader understands.
 */
export function rangeIntervals(range) {
  const out = [];
  for (const alt of range.split("||")) {
    let text = alt.trim();
    /** @type {Interval} */
    let acc = { lo: null, hi: null };
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
    if (hyphen) {
      const a = parsePartial(hyphen[1]);
      const b = parsePartial(hyphen[2]);
      if (!a || !b) return null;
      acc = intersect(comparator(">=", a.parts), comparator("<=", b.parts));
      text = "";
    }
    // `>= 22` is the same comparator as `>=22`.
    text = text.replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1");
    for (const token of text.split(/\s+/).filter(Boolean)) {
      const m = /^(>=|<=|>|<|=|\^|~>?|)(.*)$/.exec(token);
      const parsed = m && parsePartial(m[2]);
      if (!parsed) return null;
      const op = m[1] === "~>" ? "~" : m[1];
      acc = intersect(acc, comparator(op, parsed.parts));
    }
    if (!isEmpty(acc)) out.push(acc);
  }
  return out;
}

/**
 * Whether a range admits some Node `major` and nothing outside it.
 * @param {string} range
 * @param {number} major
 */
export function rangeIsMajor(range, major) {
  const intervals = rangeIntervals(range);
  if (!intervals || intervals.length === 0) return false;
  const lo = /** @type {Version} */ ([major, 0, 0]);
  const hi = /** @type {Version} */ ([major + 1, 0, 0]);
  return intervals.every(
    (r) =>
      r.lo !== null &&
      compareVersions(r.lo.v, lo) >= 0 &&
      r.hi !== null &&
      (compareVersions(r.hi.v, hi) < 0 || (compareVersions(r.hi.v, hi) === 0 && !r.hi.incl)),
  );
}
