/**
 * Each schedule's progress in `kit_schedules`, shared by every instance.
 *
 * @typedef {object} ScheduleProgress
 * @property {number} firedThrough   epoch ms: fire times up to here have been sent
 * @property {number} checkedThrough epoch ms: fire times up to here have been checked for a missed run
 *
 * @typedef {object} ScheduleState
 * @property {(name: string, key: string, since: number) => Promise<ScheduleProgress>} load
 *   reads a schedule's progress, starting it at `since` the first time
 * @property {(name: string, key: string, to: number) => Promise<void>} advanceFired
 * @property {(name: string, key: string, from: number, to: number) => Promise<boolean>} claimChecked
 *   moves `checkedThrough` from `from` to `to`; false when another pass moved it first
 */

/**
 * @param {(text: string, params?: unknown[]) => Promise<{ rows: any[] }>} query
 * @returns {ScheduleState}
 */
export function pgScheduleState(query) {
  return {
    async load(name, key, since) {
      await query(
        `insert into kit_schedules (name, key, fired_through, checked_through)
         values ($1, $2, $3, $3) on conflict (name, key) do nothing`,
        [name, key, new Date(since)],
      );
      const { rows } = await query("select fired_through, checked_through from kit_schedules where name = $1 and key = $2", [
        name,
        key,
      ]);
      return { firedThrough: rows[0].fired_through.getTime(), checkedThrough: rows[0].checked_through.getTime() };
    },
    async advanceFired(name, key, to) {
      await query("update kit_schedules set fired_through = greatest(fired_through, $3) where name = $1 and key = $2", [
        name,
        key,
        new Date(to),
      ]);
    },
    async claimChecked(name, key, from, to) {
      const { rows } = await query(
        `update kit_schedules set checked_through = $4
         where name = $1 and key = $2 and checked_through = $3 returning 1`,
        [name, key, new Date(from), new Date(to)],
      );
      return rows.length === 1;
    },
  };
}
