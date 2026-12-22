/** Just enough semver for `app-kit check`: comparing exact versions, and the floor of a range. */

/** @typedef {[number, number, number]} Version */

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

/**
 * The lowest major version an npm range admits, or null when this reader cannot tell. Only the floor
 * is read: the highest lower bound among each `||` alternative's comparators, the lowest across the
 * alternatives. `>22` and `>22.x` admit no 22.x, `>22.1` does.
 * @param {string} range
 * @returns {number | null}
 */
export function lowestMajor(range) {
  let lowest = null;
  for (const alternative of range.split("||")) {
    // In a hyphen range `A - B` only A bounds from below.
    const comparators = alternative
      .split(/\s+-\s+/)[0]
      .trim()
      .replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1")
      .split(/\s+/)
      .filter(Boolean);
    let floor = 0;
    for (const c of comparators) {
      if (c === "*" || /^[xX]/.test(c) || c.startsWith("<")) continue;
      const m = /^(>=|>|=|\^|~>|~)?v?(\d+)(\.\d)?/.exec(c);
      if (!m) return null;
      floor = Math.max(floor, Number(m[2]) + (m[1] === ">" && !m[3] ? 1 : 0));
    }
    lowest = lowest === null ? floor : Math.min(lowest, floor);
  }
  return lowest;
}
