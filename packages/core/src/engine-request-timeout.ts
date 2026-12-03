export function engineRequestDeadlineMs(value: string | undefined, defaultMs: number): number {
  if (value === undefined) return defaultMs;
  const seconds = Number(value);
  if (!/^[1-9][0-9]{0,2}$/.test(value) || seconds > 120) {
    throw new RangeError("OPEN_EVALS_ENGINE_REQUEST_TIMEOUT_SECONDS must be an integer from 1 to 120");
  }
  return Math.max(defaultMs, seconds * 1000 + 5000);
}
