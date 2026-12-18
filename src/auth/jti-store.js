/**
 * Where seen ID-token ids are kept, so a captured ID token opens at most one session. Each id is
 * kept until its token's `exp` plus 60 s; after that the token is refused as expired anyway.
 *
 * @typedef {object} JtiStore
 * @property {(jti: string, keepUntil: Date) => Promise<boolean>} claim
 *   records `jti`; resolves true when it was unseen, false when it was already recorded or
 *   `keepUntil` has passed. The second holds the line when the claim arrives after the sweep that
 *   removed an earlier claim of the same id.
 */

const SWEEP_EVERY_MS = 60_000;

/**
 * The store in the app's database, in `kit_seen_jti`, which the kit's `migrate()` makes. One row
 * per id; the insert decides atomically across instances which request saw it first.
 *
 * @param {(text: string, params?: unknown[]) => Promise<{ rowCount: number | null }>} query
 * @param {{ now?: () => number }} [options]
 * @returns {JtiStore}
 */
export function createDbJtiStore(query, { now = Date.now } = {}) {
  let lastSweep = -Infinity;
  return {
    async claim(jti, keepUntil) {
      const at = now();
      if (at - lastSweep >= SWEEP_EVERY_MS) {
        lastSweep = at;
        await query("DELETE FROM kit_seen_jti WHERE expires_at < now()");
      }
      // On the database's clock, the one the sweep uses.
      const result = await query(
        "INSERT INTO kit_seen_jti (jti, expires_at) SELECT $1, $2::timestamptz WHERE $2::timestamptz >= now() ON CONFLICT (jti) DO NOTHING",
        [jti, keepUntil],
      );
      return result.rowCount === 1;
    },
  };
}

/**
 * A store in this process's memory, for tests and for an app run without a database.
 *
 * @param {{ now?: () => number }} [options]
 * @returns {JtiStore & { size: number }}
 */
export function createMemoryJtiStore({ now = Date.now } = {}) {
  /** @type {Map<string, number>} */
  const seen = new Map();
  return {
    async claim(jti, keepUntil) {
      const at = now();
      for (const [id, until] of seen) if (until < at) seen.delete(id);
      if (keepUntil.getTime() < at || seen.has(jti)) return false;
      seen.set(jti, keepUntil.getTime());
      return true;
    },
    get size() {
      return seen.size;
    },
  };
}
