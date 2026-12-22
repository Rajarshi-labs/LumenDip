// Shared resource limits for browser-side ingestion and remote archive calls.
export const MAX_IMPORT_BYTES = 100 * 1024 * 1024;
export const MAX_LIGHT_CURVE_POINTS = 1_000_000;
export const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 30_000;
export const MAX_REMOTE_REQUEST_TIMEOUT_MS = 120_000;

export function resolveLightCurvePointLimit(value) {
  if (value === undefined || value === null || value === "") {
    return MAX_LIGHT_CURVE_POINTS;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return MAX_LIGHT_CURVE_POINTS;
  return Math.max(10, Math.min(MAX_LIGHT_CURVE_POINTS, Math.floor(parsed)));
}

export function resolveRemoteRequestTimeout(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_REMOTE_REQUEST_TIMEOUT_MS;
  return Math.max(1, Math.min(MAX_REMOTE_REQUEST_TIMEOUT_MS, Math.floor(parsed)));
}
