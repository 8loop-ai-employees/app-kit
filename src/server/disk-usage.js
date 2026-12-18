import { statfs as statfsAsync } from "node:fs/promises";

export const DISK_USAGE_INTERVAL_MS = 60_000;

/**
 * Logs a `disk.usage` record for `path` now and then each minute. Cloud Run reports no volume
 * metric, and `/tmp` is an in-memory volume counted against the instance's memory, so this record
 * is the only signal before it fills. The timer does not keep the process alive, and with
 * request-based billing it fires only while the instance has CPU.
 *
 * @param {object} options
 * @param {import("pino").Logger} options.logger
 * @param {string} [options.path]
 * @param {number} [options.intervalMs]
 * @param {typeof statfsAsync} [options.statfs]
 * @returns {{ record: () => Promise<void>, stop: () => void }}
 */
export function startDiskUsage({ logger, path = "/tmp", intervalMs = DISK_USAGE_INTERVAL_MS, statfs = statfsAsync }) {
  const record = async () => {
    try {
      const stats = await statfs(path);
      const totalBytes = stats.blocks * stats.bsize;
      const usedBytes = (stats.blocks - stats.bfree) * stats.bsize;
      const percent = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10) : 0;
      logger.info({ path, percent, usedBytes, totalBytes }, "disk.usage");
    } catch (error) {
      logger.warn({ path, err: error }, "disk.usage.failed");
    }
  };
  void record();
  const timer = setInterval(record, intervalMs);
  timer.unref();
  return { record, stop: () => clearInterval(timer) };
}
