// Canonical observation preparation shared by every photometry input path.
// It validates, quality-filters, sorts and merges repeated timestamps before
// normalization or period search.
import { resolveLightCurvePointLimit } from "./limits.js";

function validUncertainty(value) {
  const error = Number(value);
  return Number.isFinite(error) && error > 0 ? error : null;
}

function numericQuality(value) {
  if (value === null || value === undefined || (typeof value === "string" && !value.trim())) return null;
  const quality = Number(value);
  return Number.isFinite(quality) ? quality : null;
}

function mergeQuality(left, right) {
  const a = numericQuality(left);
  const b = numericQuality(right);
  if (a === null && b === null) return null;
  // Quality columns are bitmasks, so OR is the only safe way to ensure that
  // duplicate cadences preserve every non-zero quality flag.
  return ((a ?? 0) | (b ?? 0)) >>> 0;
}

function mergeDuplicate(previous, next) {
  const previousError = validUncertainty(previous.error);
  const nextError = validUncertainty(next.error);
  let flux;
  let error = null;

  if (previousError && nextError) {
    const previousWeight = 1 / (previousError * previousError);
    const nextWeight = 1 / (nextError * nextError);
    flux = (previous.flux * previousWeight + next.flux * nextWeight) / (previousWeight + nextWeight);
    error = Math.sqrt(1 / (previousWeight + nextWeight));
  } else {
    // Do not mix inverse-variance and unit weights: if any duplicate has no
    // usable uncertainty, use an unweighted mean and mark the merged error
    // unknown rather than inventing a precision.
    flux = (previous.flux + next.flux) / 2;
  }

  return {
    ...previous,
    flux,
    error,
    quality: mergeQuality(previous.quality, next.quality)
  };
}

export function prepareLightCurve(inputPoints, options = {}) {
  if (!Array.isArray(inputPoints)) throw new Error("Observations must be supplied as an array.");
  const maxPoints = resolveLightCurvePointLimit(options.maxPoints);
  if (inputPoints.length > maxPoints) {
    throw new Error("Light curve exceeds the configured observation limit of " + maxPoints.toLocaleString() + ".");
  }
  const excludeFlagged = options.excludeFlagged !== false;
  const valid = [];
  let rejectedInvalidCount = 0;
  let rejectedQualityCount = 0;

  for (const candidate of inputPoints) {
    const rawTime = candidate?.time;
    const rawFlux = candidate?.flux;
    const blankTime = rawTime === null || rawTime === undefined ||
      (typeof rawTime === "string" && !rawTime.trim());
    const blankFlux = rawFlux === null || rawFlux === undefined ||
      (typeof rawFlux === "string" && !rawFlux.trim());
    const time = blankTime ? NaN : Number(rawTime);
    const flux = blankFlux ? NaN : Number(rawFlux);
    if (!candidate || !Number.isFinite(time) || !Number.isFinite(flux) || flux === 0) {
      rejectedInvalidCount += 1;
      continue;
    }
    const quality = numericQuality(candidate.quality);
    if (excludeFlagged && quality !== null && quality !== 0) {
      rejectedQualityCount += 1;
      continue;
    }
    valid.push({
      ...candidate,
      time,
      flux,
      error: validUncertainty(candidate.error),
      quality
    });
  }

  valid.sort((a, b) => a.time - b.time);
  const groups = [];
  for (const point of valid) {
    const previousGroup = groups[groups.length - 1];
    if (previousGroup && previousGroup[0].time === point.time) previousGroup.push(point);
    else groups.push([point]);
  }

  const points = groups.map((group) => {
    if (group.length === 1) return group[0];
    const allHaveErrors = group.every((point) => point.error !== null);
    let flux;
    let error = null;
    if (allHaveErrors) {
      // Scale inverse-variance weights by the smallest quoted uncertainty.
      // The ratios are <= 1, avoiding overflow from 1/error² for tiny finite
      // error bars while preserving the exact weighted-mean result.
      const minimumError = Math.min(...group.map((point) => point.error));
      const weights = group.map((point) => (minimumError / point.error) ** 2);
      const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
      flux = group.reduce((sum, point, index) => sum + point.flux * weights[index], 0) / totalWeight;
      error = minimumError / Math.sqrt(totalWeight);
    } else {
      flux = group.reduce((sum, point) => sum + point.flux, 0) / group.length;
    }
    const quality = group.reduce((flags, point) => mergeQuality(flags, point.quality), null);
    return { ...group[0], flux, error, quality };
  });
  const duplicateCount = valid.length - groups.length;

  if (points.length < 10) {
    throw new Error("Fewer than 10 distinct valid observations remain after validation and quality filtering.");
  }
  if (!(points[points.length - 1].time > points[0].time)) {
    throw new Error("Observation times must span a non-zero interval.");
  }

  return {
    points,
    inputCount: inputPoints.length,
    rejectedInvalidCount,
    rejectedQualityCount,
    duplicateCount,
    excludeFlagged
  };
}
