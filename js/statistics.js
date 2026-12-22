// Robust statistics used by the analysis pipeline.
// MAD is computed over the complete sample. For Gaussian noise, 1.4826 × MAD
// estimates sigma; unlike a one-sided truncated-sample MAD, this calibration
// is not biased low by selecting only observations above the median.

export const GAUSSIAN_MAD_SCALE = 1.482602218505602;
export const DEFAULT_NOISE_FLOOR = 1e-7;

export function median(values) {
  if (!Array.isArray(values) && !ArrayBuffer.isView(values)) return NaN;
  const sorted = Array.from(values, Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return NaN;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function quantile(values, q) {
  const sorted = Array.from(values, Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return NaN;
  const probability = Math.max(0, Math.min(1, Number(q)));
  const index = Math.max(0, Math.min(sorted.length - 1, Math.floor(probability * (sorted.length - 1))));
  return sorted[index];
}

export function medianAbsoluteDeviation(values, center = median(values)) {
  if (!Number.isFinite(center)) return NaN;
  const deviations = Array.from(values, Number)
    .filter(Number.isFinite)
    .map((value) => Math.abs(value - center));
  return median(deviations);
}

export function estimateRobustNoise(values, reportedErrors = [], floor = DEFAULT_NOISE_FLOOR) {
  const finiteValues = Array.from(values, Number).filter(Number.isFinite);
  if (finiteValues.length < 2) {
    throw new Error("At least two finite flux values are required to estimate photometric scatter.");
  }
  const center = median(finiteValues);
  const mad = medianAbsoluteDeviation(finiteValues, center);
  const observedSigma = Number.isFinite(mad) ? mad * GAUSSIAN_MAD_SCALE : 0;
  const validErrors = Array.from(reportedErrors, Number).filter((value) => Number.isFinite(value) && value > 0);
  const quotedErrorMedian = validErrors.length ? median(validErrors) : 0;
  const noiseFloor = Number.isFinite(Number(floor)) && Number(floor) > 0 ? Number(floor) : DEFAULT_NOISE_FLOOR;
  const sigma = Math.max(observedSigma, quotedErrorMedian, noiseFloor);
  return {
    center,
    mad,
    observedSigma,
    quotedErrorMedian,
    noiseFloor,
    sigma,
    method: validErrors.length
      ? "maximum of full-sample Gaussian-scaled MAD, median quoted uncertainty and numerical floor"
      : "full-sample Gaussian-scaled MAD with numerical floor",
    sampleCount: finiteValues.length,
    errorCount: validErrors.length
  };
}
