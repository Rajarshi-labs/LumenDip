// Transparent, browser-side transit analysis. This is not an ML classifier.
export function median(values) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1))));
  return sorted[index];
}
function wrapPhase(value) {
  return ((value % 1) + 1) % 1;
}
function countObservedEvents(points, period, epoch, durationFraction, noise, baseline, expectedDepth) {
  const byCycle = new Map();
  for (const point of points) {
    const cycle = Math.round((point.time - epoch) / period);
    const phaseDistance = Math.abs(wrapPhase((point.time - epoch) / period + 0.5) - 0.5);
    if (phaseDistance <= durationFraction / 2) {
      if (!byCycle.has(cycle)) byCycle.set(cycle, []);
      byCycle.get(cycle).push(point.normalized);
    }
  }
  let events = 0;
  for (const samples of byCycle.values()) {
    if (samples.length < 3) continue;
    const eventMedian = median(samples);
    // A phase-window crossing is an event only when that individual cycle
    // contains a measurable dip, not merely baseline points at the same phase.
    if (baseline - eventMedian > Math.max(noise * 4, expectedDepth * 0.25, 1e-6)) events += 1;
  }
  return events;
}
function searchBoxLeastSquares(points, minPeriod, maxPeriod, noise, baseline) {
  const span = points[points.length - 1].time - points[0].time;
  if (!(maxPeriod > minPeriod) || span <= 0) return null;
  const bins = 120;
  const trials = 1200;
  let best = null;
  const origin = points[0].time;
  for (let trial = 0; trial < trials; trial += 1) {
    const period = minPeriod + (maxPeriod - minPeriod) * trial / (trials - 1);
    const sums = new Float64Array(bins);
    const counts = new Uint32Array(bins);
    for (const point of points) {
      const phase = wrapPhase((point.time - origin) / period);
      const bin = Math.min(bins - 1, Math.floor(phase * bins));
      sums[bin] += point.normalized;
      counts[bin] += 1;
    }
    const totalSum = sums.reduce((a, b) => a + b, 0);
    const totalCount = counts.reduce((a, b) => a + b, 0);
    if (totalCount < 20) continue;
    for (let width = 1; width <= 10; width += 1) {
      for (let start = 0; start < bins; start += 1) {
        let inSum = 0;
        let inCount = 0;
        for (let offset = 0; offset < width; offset += 1) {
          const index = (start + offset) % bins;
          inSum += sums[index];
          inCount += counts[index];
        }
        const outCount = totalCount - inCount;
        if (inCount < 3 || outCount < 10) continue;
        const depth = totalSum / totalCount - inSum / inCount;
        if (depth <= 0) continue;
        const score = depth / noise * Math.sqrt(inCount * outCount / totalCount);
        if (!best || score > best.score) {
          const centerPhase = wrapPhase((start + width / 2) / bins);
          const epoch = origin + centerPhase * period;
          const durationFraction = width / bins;
          best = { period, epoch, durationFraction, durationDays: period * durationFraction, depth, score };
        }
      }
    }
  }
  if (best) best.events = countObservedEvents(points, best.period, best.epoch, best.durationFraction, noise, baseline, best.depth);
  return best;
}

export function analyzeLightCurve(inputPoints, options = {}) {
  if (!Array.isArray(inputPoints) || inputPoints.length < 10) throw new Error("At least 10 observations are needed for analysis.");
  const points = inputPoints
    .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.flux))
    .map((p) => ({ ...p }))
    .sort((a, b) => a.time - b.time);
  if (points.length < 10) throw new Error("The dataset does not contain enough valid observations.");

  const times = points.map((p) => p.time);
  const fluxes = points.map((p) => p.flux);
  const spanDays = times[times.length - 1] - times[0];
  if (!(spanDays > 0)) throw new Error("Observation times must cover a non-zero time interval.");

  // The 75th percentile is used as a robust reference level so a transit does not
  // pull the baseline down as strongly as the arithmetic mean would.
  const baseline = quantile(fluxes, 0.75);
  if (!Number.isFinite(baseline) || baseline === 0) throw new Error("The flux baseline is zero or invalid.");
  for (const point of points) point.normalized = point.flux / baseline;

  const center = median(points.map((p) => p.normalized));
  const upperHalf = points.filter((p) => p.normalized >= center).map((p) => p.normalized);
  const upperMedian = median(upperHalf);
  const mad = median(upperHalf.map((value) => Math.abs(value - upperMedian)));
  const noise = Math.max(1.4826 * (Number.isFinite(mad) ? mad : 0), 1e-7);
  const gaps = [];
  for (let i = 1; i < times.length; i += 1) {
    const gap = times[i] - times[i - 1];
    if (gap > 0) gaps.push(gap);
  }
  const cadenceDays = median(gaps);
  const minPeriod = Math.max(Number(options.minPeriodDays) || cadenceDays * 4, cadenceDays * 2.5);
  const requestedMax = Number(options.maxPeriodDays) || Math.min(spanDays / 2, 30);
  const maxPeriod = Math.min(requestedMax, spanDays / 2);
  const maxSearchPoints = 30000;
  const stride = Math.max(1, Math.ceil(points.length / maxSearchPoints));
  const searchPoints = stride === 1 ? points : points.filter((_, index) => index % stride === 0);
  const best = searchBoxLeastSquares(searchPoints, minPeriod, maxPeriod, noise, upperMedian);

  const minimum = quantile(points.map((p) => p.normalized), 0.02);
  const singleDipDepth = Math.max(0, 1 - minimum);
  const hasRepeatedTransit = Boolean(best && best.events >= 2);
  const depth = hasRepeatedTransit ? best.depth : singleDipDepth;
  const depthPpm = depth * 1e6;
  const noisePpm = noise * 1e6;
  // Use the BLS box-search statistic for repeated events. For one isolated dip,
  // report only a depth-to-scatter ratio; it is not a periodic detection SNR.
  const snr = hasRepeatedTransit ? best.score : (depth > 0 ? depth / noise : 0);
  const events = hasRepeatedTransit ? best.events : (singleDipDepth > noise * 3 ? 1 : 0);
  const candidate = hasRepeatedTransit && best.score >= 7.1;
  const stellarRadiusSolar = Math.max(0.05, Number(options.stellarRadiusSolar) || 1);
  const radiusEarth = depth > 0 ? Math.sqrt(depth) * 109.1 * stellarRadiusSolar : null;

  return {
    points: points.map(({ time, flux, normalized, error }) => ({ time, flux, normalized, error: error ?? null })),
    pointCount: points.length,
    searchPointCount: searchPoints.length,
    searchWasSampled: searchPoints.length !== points.length,
    spanDays,
    cadenceDays,
    baselineFlux: baseline,
    depthFraction: depth,
    depthPpm,
    noisePpm,
    snr,
    eventCount: events,
    hasRepeatedTransit,
    candidate,
    status: candidate ? "Promising periodic transit signal" :
      hasRepeatedTransit ? "Periodic dip found; below the 7.1σ screening threshold" :
      events === 1 ? "Single dip only; orbital period cannot yet be established" :
      "No convincing repeated transit found",
    periodDays: hasRepeatedTransit ? best.period : null,
    epoch: hasRepeatedTransit ? best.epoch : null,
    durationHours: hasRepeatedTransit ? best.durationDays * 24 : null,
    radiusEarth,
    stellarRadiusSolar,
    bestPeriodScore: best ? best.score : null
  };
}

export function foldLightCurve(points, period, epoch) {
  if (!(period > 0)) return [];
  return points.map((point) => ({
    phase: wrapPhase((point.time - epoch) / period),
    normalized: point.normalized ?? point.flux,
    time: point.time
  })).sort((a, b) => a.phase - b.phase);
}
