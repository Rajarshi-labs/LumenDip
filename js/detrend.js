import { median, medianAbsoluteDeviation, quantile } from "./statistics.js";

function cadenceSegments(points, gapFactor = 2.5) {
  if (points.length < 2) return [[0, points.length]];
  const gaps = [];
  for (let index = 1; index < points.length; index += 1) {
    const gap = points[index].time - points[index - 1].time;
    if (Number.isFinite(gap) && gap > 0) gaps.push(gap);
  }
  if (!gaps.length) return [[0, points.length]];
  const cadence = quantile(gaps, 0.25);
  const splitThreshold = cadence * Math.max(1.5, Number(gapFactor) || 2.5);
  const segments = [];
  let start = 0;
  for (let index = 1; index < points.length; index += 1) {
    if (points[index].time - points[index - 1].time > splitThreshold) {
      if (index > start) segments.push([start, index]);
      start = index;
    }
  }
  if (points.length > start) segments.push([start, points.length]);
  return segments;
}

function isProtectedTransit(point, options) {
  const period = Number(options.periodDays);
  const epoch = Number(options.epoch);
  const duration = Number(options.durationHours) / 24;
  if (!(period > 0) || !Number.isFinite(epoch) || !(duration > 0)) return false;
  const padding = Math.max(1, Number(options.maskPadding) || 1.5);
  const phase = ((point.time - epoch) / period) % 1;
  const wrapped = ((phase + 0.5) % 1 + 1) % 1 - 0.5;
  return Math.abs(wrapped) <= (duration * padding) / (2 * period);
}

function robustWindowMedian(points, start, end, options) {
  const values = [];
  for (let index = start; index < end; index += 1) {
    if (!isProtectedTransit(points[index], options)) values.push(points[index].flux);
  }
  const minPoints = Math.max(3, Math.floor(Number(options.minWindowPoints) || 7));
  const source = values.length >= minPoints
    ? values
    : points.slice(start, end).map((point) => point.flux);
  if (!source.length) return NaN;
  const center = median(source);
  const mad = medianAbsoluteDeviation(source, center);
  const sigma = Number.isFinite(mad) ? 1.482602218505602 * mad : 0;
  if (!(sigma > 0)) return center;
  const clipped = source.filter((value) => Math.abs(value - center) <= Math.max(4.5 * sigma, 1e-12));
  return clipped.length >= minPoints ? median(clipped) : center;
}

function interpolateTrend(time, knots) {
  if (knots.length === 1 || time <= knots[0].time) return knots[0].value;
  const last = knots[knots.length - 1];
  if (time >= last.time) return last.value;
  let low = 0;
  let high = knots.length - 1;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (knots[middle].time <= time) low = middle;
    else high = middle;
  }
  const left = knots[low];
  const right = knots[high];
  const fraction = (time - left.time) / (right.time - left.time);
  return left.value + (right.value - left.value) * fraction;
}

function detrendSegment(points, start, end, windowDays, options) {
  const segment = points.slice(start, end);
  const segmentMedian = median(segment.map((point) => point.flux));
  if (segment.length < 3 || !(windowDays > 0) ||
      segment[segment.length - 1].time - segment[0].time < windowDays * 0.5) {
    return {
      values: segment.map((point) => segmentMedian),
      fallback: true,
      knotCount: 1
    };
  }

  const firstTime = segment[0].time;
  const lastTime = segment[segment.length - 1].time;
  const segmentGaps = segment.slice(1).map((point, index) => point.time - segment[index].time).filter((gap) => gap > 0);
  const cadenceDays = segmentGaps.length ? quantile(segmentGaps, 0.25) : windowDays;
  let stepDays = Math.max(windowDays / 4, cadenceDays * 2, 1e-6);
  const maximumKnots = Math.max(16, Math.min(20000, Math.floor(Number(options.maxKnots) || 5000)));
  const requiredKnots = Math.ceil((lastTime - firstTime) / stepDays) + 1;
  if (requiredKnots > maximumKnots) stepDays = (lastTime - firstTime) / (maximumKnots - 1);
  const centers = [firstTime];
  for (let center = firstTime + stepDays; center < lastTime; center += stepDays) centers.push(center);
  if (centers[centers.length - 1] !== lastTime) centers.push(lastTime);

  const knots = [];
  let left = start;
  let right = start;
  for (const center of centers) {
    const halfWindow = windowDays / 2;
    while (left < end && points[left].time < center - halfWindow) left += 1;
    if (right < left) right = left;
    while (right < end && points[right].time <= center + halfWindow) right += 1;
    let value = robustWindowMedian(points, left, right, options);
    if (!(value > 0) || !Number.isFinite(value)) value = segmentMedian;
    knots.push({ time: center, value });
  }

  return {
    values: segment.map((point) => interpolateTrend(point.time, knots)),
    fallback: false,
    knotCount: knots.length
  };
}

export function detrendLightCurve(inputPoints, options = {}) {
  if (!Array.isArray(inputPoints) || inputPoints.length < 10) {
    throw new Error("At least 10 observations are required for detrending.");
  }
  const windowDays = Number(options.windowDays);
  if (!(windowDays > 0) || !Number.isFinite(windowDays)) {
    throw new Error("A positive detrending window in days is required.");
  }
  const points = inputPoints
    .map((point) => ({ ...point, time: Number(point.time), flux: Number(point.flux) }))
    .sort((a, b) => a.time - b.time);
  if (points.some((point) => !Number.isFinite(point.time) || !Number.isFinite(point.flux) || point.flux === 0)) {
    throw new Error("Detrending requires finite, non-zero time/flux observations.");
  }

  const knownDurationDays = Number(options.durationHours) / 24;
  const effectiveWindowDays = Number.isFinite(knownDurationDays) && knownDurationDays > 0
    ? Math.max(windowDays, knownDurationDays * 3)
    : windowDays;
  const segments = cadenceSegments(points, options.gapFactor);
  const trends = new Array(points.length);
  let fallbackSegments = 0;
  let knotCount = 0;

  for (const [start, end] of segments) {
    const result = detrendSegment(points, start, end, effectiveWindowDays, options);
    if (result.fallback) fallbackSegments += 1;
    knotCount += result.knotCount;
    for (let offset = 0; offset < result.values.length; offset += 1) {
      trends[start + offset] = result.values[offset];
    }
  }

  const validTrend = trends.filter((value) => Number.isFinite(value) && value > 0);
  if (validTrend.length !== points.length) {
    throw new Error("Detrending could not estimate a positive local baseline for every observation.");
  }
  const referenceTrend = median(validTrend);
  const detrended = points.map((point, index) => {
    const trend = trends[index];
    const scale = referenceTrend / trend;
    return {
      ...point,
      rawFlux: point.rawFlux ?? point.flux,
      rawError: point.rawError ?? point.error ?? null,
      trend,
      flux: point.flux * scale,
      error: Number.isFinite(point.error) && point.error > 0 ? point.error * scale : null
    };
  });

  return {
    points: detrended,
    metadata: {
      method: "gap-aware running robust median with linear interpolation",
      windowDays: effectiveWindowDays,
      requestedWindowDays: windowDays,
      segmentCount: segments.length,
      knotCount,
      fallbackSegments,
      protectedTransitMask: Number(options.periodDays) > 0 &&
        Number.isFinite(Number(options.epoch)) && Number(options.durationHours) > 0,
      referenceTrend
    }
  };
}
