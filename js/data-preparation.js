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
    // Normalize fluxes by their largest absolute value before summing.
    // This keeps a valid weighted or arithmetic mean finite even when the
    // raw finite flux values would overflow if added directly.
    let fluxScale = 0;
    for (const point of group) fluxScale = Math.max(fluxScale, Math.abs(point.flux));
    if (!(fluxScale > 0) || !Number.isFinite(fluxScale)) {
      throw new RangeError("Duplicate cadence merge requires finite non-zero flux values.");
    }

    let weights;
    if (allHaveErrors) {
      // Scale inverse-variance weights by the smallest quoted uncertainty.
      // Ratios are <= 1, avoiding overflow from 1/error² for tiny error bars.
      let minimumError = Infinity;
      for (const point of group) minimumError = Math.min(minimumError, point.error);
      weights = group.map((point) => (minimumError / point.error) ** 2);
      const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
      let weightedScaledFlux = 0;
      let compensation = 0;
      for (let index = 0; index < group.length; index += 1) {
        const term = (group[index].flux / fluxScale) * weights[index];
        const corrected = term - compensation;
        const next = weightedScaledFlux + corrected;
        compensation = (next - weightedScaledFlux) - corrected;
        weightedScaledFlux = next;
      }
      const normalizedMean = weightedScaledFlux / totalWeight;
      if (!Number.isFinite(normalizedMean) || !(totalWeight > 0) || !Number.isFinite(totalWeight)) {
        throw new RangeError("Duplicate cadence weighted mean exceeded the supported numeric range.");
      }
      flux = Math.max(-1, Math.min(1, normalizedMean)) * fluxScale;
      const mergedError = minimumError / Math.sqrt(totalWeight);
      error = Number.isFinite(mergedError) && mergedError > 0 ? mergedError : null;
    } else {
      let scaledSum = 0;
      let compensation = 0;
      for (const point of group) {
        const corrected = point.flux / fluxScale - compensation;
        const next = scaledSum + corrected;
        compensation = (next - scaledSum) - corrected;
        scaledSum = next;
      }
      const normalizedMean = scaledSum / group.length;
      if (!Number.isFinite(normalizedMean)) {
        throw new RangeError("Duplicate cadence arithmetic mean exceeded the supported numeric range.");
      }
      flux = Math.max(-1, Math.min(1, normalizedMean)) * fluxScale;
    }
    if (!Number.isFinite(flux)) {
      throw new RangeError("Duplicate cadence merge produced a non-finite mean flux.");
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
