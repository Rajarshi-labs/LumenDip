// Weighted, phase-binned Box Least Squares (BLS) transit search.
// Method follows the periodic box model and weighted least-squares objective
// described by Kovacs, Zucker & Mazeh (2002) and Astropy's BLS documentation.
// This browser implementation is an approximation, not Astropy-equivalent code.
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
function countObservedEvents(points, period, epoch, durationDays, noise, baseline, expectedDepth) {
  const halfPhase = durationDays / period / 2;
  const byCycle = new Map();
  for (const point of points) {
    const cycle = Math.round((point.time - epoch) / period);
    const phaseDistance = Math.abs(wrapPhase((point.time - epoch) / period + 0.5) - 0.5);
    if (phaseDistance <= halfPhase) {
      if (!byCycle.has(cycle)) byCycle.set(cycle, []);
      byCycle.get(cycle).push(point.normalized);
    }
  }
  let events = 0;
  for (const values of byCycle.values()) {
    if (values.length < 2) continue;
    const eventMedian = median(values);
    if (baseline - eventMedian > Math.max(noise * 3, expectedDepth * 0.25, 1e-6)) events += 1;
  }
  return events;
}
function makeWeights(points, noise) {
  return points.map((point) => {
    // Flux uncertainties must be in the same normalized units as point.normalized.
    // analyzeLightCurve computes normalizedError = error / referenceFlux before
    // the search; using the raw detector-unit error here silently destroys the
    // statistical weighting for FITS products such as Kepler PDCSAP_FLUX.
    const measuredSigma = Number.isFinite(point.normalizedError) && point.normalizedError > 0
      ? point.normalizedError
      : 0;
    // Do not let unrealistically small quoted errors overpower the scatter
    // actually visible in the out-of-transit data.
    const sigma = Math.max(measuredSigma, noise, 1e-12);
    return 1 / (sigma * sigma);
  });
}
function evaluatePeriod(points, weights, period, origin, bins, durationsHours, noise) {
  const sums = new Float64Array(bins);
  const weightSums = new Float64Array(bins);
  const counts = new Uint32Array(bins);
  let totalY = 0, totalWeight = 0;
  for (let index = 0; index < points.length; index += 1) {
    const phase = wrapPhase((points[index].time - origin) / period);
    const bin = Math.min(bins - 1, Math.floor(phase * bins));
    const weight = weights[index];
    const weightedFlux = points[index].normalized * weight;
    sums[bin] += weightedFlux;
    weightSums[bin] += weight;
    counts[bin] += 1;
    totalY += weightedFlux;
    totalWeight += weight;
  }
  if (totalWeight <= 0) return null;
  const prefixY = new Float64Array(bins * 2 + 1);
  const prefixW = new Float64Array(bins * 2 + 1);
  const prefixN = new Uint32Array(bins * 2 + 1);
  for (let i = 0; i < bins * 2; i += 1) {
    const j = i % bins;
    prefixY[i + 1] = prefixY[i] + sums[j];
    prefixW[i + 1] = prefixW[i] + weightSums[j];
    prefixN[i + 1] = prefixN[i] + counts[j];
  }
  let best = null;
  const maxDurationDays = period * 0.2;
  for (const hours of durationsHours) {
    const durationDays = hours / 24;
    if (durationDays > maxDurationDays) continue;
    const width = Math.max(1, Math.min(Math.floor(bins * 0.2), Math.round(durationDays / period * bins)));
    for (let start = 0; start < bins; start += 1) {
      const end = start + width;
      const inY = prefixY[end] - prefixY[start];
      const inW = prefixW[end] - prefixW[start];
      const inN = prefixN[end] - prefixN[start];
      const outW = totalWeight - inW;
      const outN = points.length - inN;
      if (inN < 3 || outN < 10 || inW <= 0 || outW <= 0) continue;
      const inMean = inY / inW;
      const outMean = (totalY - inY) / outW;
      const depth = outMean - inMean;
      if (!(depth > 0)) continue;
      const depthError = Math.sqrt(1 / inW + 1 / outW);
      const snr = depth / depthError;
      if (!best || snr > best.score) {
        const centerPhase = wrapPhase((start + width / 2) / bins);
        best = {
          period,
          epoch: origin + centerPhase * period,
          durationDays,
          durationHours: durationDays * 24,
          durationFraction: durationDays / period,
          depth,
          depthError,
          score: snr,
          inTransitCount: inN
        };
      }
    }
  }
  return best;
}
function searchBoxLeastSquares(points, noise, baseline, options = {}) {
  const span = points[points.length - 1].time - points[0].time;
  const cadenceDays = median(points.slice(1).map((point, index) => point.time - points[index].time).filter((gap) => gap > 0));
  const minPeriod = Math.max(Number(options.minPeriodDays) || cadenceDays * 4, cadenceDays * 2.5);
  const maxPeriod = Math.min(Number(options.maxPeriodDays) || Math.min(span / 2, 30), span / 2);
  if (!(maxPeriod > minPeriod) || span <= 0) return { best: null, trialCount: 0, gridLimited: false };
  const minDurationHours = Math.max(0.5, cadenceDays * 24 * 1.25);
  const durationsHours = [0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 18, 24].filter((hours) => hours >= minDurationHours * 0.8);
  const searchDurations = durationsHours.length ? durationsHours : [minDurationHours];
  const weights = makeWeights(points, noise);
  const bins = Math.max(128, Math.min(1024, Number(options.bins) || 512));
  const origin = points[0].time;
  const lowFrequency = 1 / maxPeriod;
  const highFrequency = 1 / minPeriod;
  // Frequency spacing follows the transit-duration / observing-baseline scaling
  // used by BLS period-grid heuristics: df = q_min / (oversample * T).
  // A cap keeps client-side work bounded.
  const oversample = Math.max(2, Number(options.oversample) || 5);
  const minimumDurationDays = minDurationHours / 24;
  const frequencyStep = minimumDurationDays / (oversample * span);
  const requestedTrials = Math.max(2, Math.ceil((highFrequency - lowFrequency) / frequencyStep) + 1);
  const maxTrials = Math.max(250, Math.min(8000, Number(options.maxPeriodTrials) || 3500));
  const trialCount = Math.min(requestedTrials, maxTrials);
  const gridLimited = requestedTrials > trialCount;
  let best = null;
  let bestFrequency = null;
  const evaluate = (frequency) => evaluatePeriod(points, weights, 1 / frequency, origin, bins, searchDurations, noise);

  for (let trial = 0; trial < trialCount; trial += 1) {
    const fraction = trialCount === 1 ? 0 : trial / (trialCount - 1);
    const frequency = lowFrequency + (highFrequency - lowFrequency) * fraction;
    const result = evaluate(frequency);
    if (result && (!best || result.score > best.score)) {
      best = result;
      bestFrequency = frequency;
    }
  }
  // Refine around the strongest coarse-grid peak to reduce frequency-grid bias.
  if (bestFrequency !== null && trialCount > 1) {
    const step = (highFrequency - lowFrequency) / (trialCount - 1);
    const refineLow = Math.max(lowFrequency, bestFrequency - step);
    const refineHigh = Math.min(highFrequency, bestFrequency + step);
    for (let trial = 0; trial <= 40; trial += 1) {
      const frequency = refineLow + (refineHigh - refineLow) * trial / 40;
      const result = evaluate(frequency);
      if (result && result.score > best.score) {
        best = result;
        bestFrequency = frequency;
      }
    }
  }
  if (best) best.events = countObservedEvents(points, best.period, best.epoch, best.durationDays, noise, baseline, best.depth);
  return { best, trialCount, requestedTrials, gridLimited, durationsHours: searchDurations, frequencyStep };
}
function seededRandom(seedValue) {
  let seed = (Number(seedValue) || 20261222) >>> 0;
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}
function estimatePermutationFalseAlarm(points, noise, baseline, options = {}) {
  const trials = Math.max(0, Math.min(128, Math.floor(Number(options.falseAlarmTrials) || 0)));
  if (!trials || points.length < 30) return null;

  // Keep this diagnostic computationally bounded and compare real/shuffled
  // data on precisely the same coarse period/duration grid.
  const maxPoints = Math.max(300, Math.min(2500, Number(options.falseAlarmMaxPoints) || 2500));
  const stride = Math.max(1, Math.ceil(points.length / maxPoints));
  const sample = stride === 1 ? points : points.filter((_, index) => index % stride === 0);
  if (sample.length < 30) return null;

  const searchOptions = {
    minPeriodDays: options.minPeriodDays,
    maxPeriodDays: options.maxPeriodDays,
    oversample: 4,
    maxPeriodTrials: 250,
    bins: 256
  };
  const observed = searchBoxLeastSquares(sample, noise, baseline, searchOptions).best;
  if (!observed || observed.events < 2) return null;

  const shuffledFlux = sample.map((point) => point.normalized);
  const random = seededRandom(options.falseAlarmSeed);
  let exceedances = 0;
  for (let trial = 0; trial < trials; trial += 1) {
    for (let index = shuffledFlux.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(random() * (index + 1));
      [shuffledFlux[index], shuffledFlux[swap]] = [shuffledFlux[swap], shuffledFlux[index]];
    }
    const shuffled = sample.map((point, index) => ({ ...point, normalized: shuffledFlux[index] }));
    const nullBest = searchBoxLeastSquares(shuffled, noise, baseline, searchOptions).best;
    if (nullBest && nullBest.score >= observed.score) exceedances += 1;
  }
  return {
    probability: (exceedances + 1) / (trials + 1),
    trials,
    exceedances,
    sampleCount: sample.length,
    resolution: 1 / (trials + 1),
    method: "Flux-permutation global BLS diagnostic (coarse grid)",
    limitations: "Permutation breaks time-correlated stellar and instrumental noise; this is not a calibrated false-alarm probability."
  };
}
export function analyzeLightCurve(inputPoints, options = {}) {
  if (!Array.isArray(inputPoints) || inputPoints.length < 10) throw new Error("At least 10 observations are needed for analysis.");
  const validPoints = inputPoints
    .filter((point) => Number.isFinite(point.time) && Number.isFinite(point.flux) && point.flux !== 0)
    .map((point) => ({ ...point }))
    .sort((a, b) => a.time - b.time);
  const rejectedQualityCount = options.excludeFlagged === false ? 0 :
    validPoints.filter((point) => point.quality !== undefined && point.quality !== null && Number(point.quality) !== 0).length;
  const points = options.excludeFlagged === false ? validPoints :
    validPoints.filter((point) => point.quality === undefined || point.quality === null || Number(point.quality) === 0);
  if (points.length < 10) throw new Error("Fewer than 10 observations remain after applying the quality filter.");
  const times = points.map((point) => point.time);
  const fluxes = points.map((point) => point.flux);
  const spanDays = times[times.length - 1] - times[0];
  if (!(spanDays > 0)) throw new Error("Observation times must cover a non-zero time interval.");

  const referenceFlux = quantile(fluxes, 0.75);
  if (!Number.isFinite(referenceFlux) || referenceFlux === 0) throw new Error("The flux reference level is zero or invalid.");
  for (const point of points) {
    point.normalized = point.flux / referenceFlux;
    point.normalizedError = Number.isFinite(point.error) && point.error > 0
      ? point.error / Math.abs(referenceFlux)
      : null;
  }

  const central = median(points.map((point) => point.normalized));
  const highSide = points.filter((point) => point.normalized >= central).map((point) => point.normalized);
  const highMedian = median(highSide);
  const scatter = median(highSide.map((value) => Math.abs(value - highMedian)));
  const robustNoise = Math.max(1.4826 * (Number.isFinite(scatter) ? scatter : 0), 1e-7);
  const searchStride = Math.max(1, Math.ceil(points.length / 12000));
  const searchPoints = searchStride === 1 ? points : points.filter((_, index) => index % searchStride === 0);
  const search = searchBoxLeastSquares(searchPoints, robustNoise, highMedian, options);
  const best = search.best;
  const shallowest = quantile(points.map((point) => point.normalized), 0.02);
  const singleDipDepth = Math.max(0, highMedian - shallowest);
  const hasRepeatedTransit = Boolean(best && best.events >= 2);
  const depth = hasRepeatedTransit ? best.depth : singleDipDepth;
  const eventCount = hasRepeatedTransit ? best.events : (singleDipDepth > robustNoise * 3 ? 1 : 0);
  const snr = hasRepeatedTransit ? best.score : (depth > 0 ? depth / robustNoise : 0);
  const falseAlarm = hasRepeatedTransit
    ? estimatePermutationFalseAlarm(searchPoints, robustNoise, highMedian, options)
    : null;
  const candidate = hasRepeatedTransit && snr >= 7.1 &&
    (!falseAlarm || falseAlarm.probability <= 0.05);
  const stellarRadiusSolar = Math.max(0.05, Number(options.stellarRadiusSolar) || 1);
  const radiusEarth = depth > 0 ? Math.sqrt(depth) * 109.1 * stellarRadiusSolar : null;
  const gaps = [];
  for (let index = 1; index < times.length; index += 1) gaps.push(times[index] - times[index - 1]);
  const cadenceDays = median(gaps.filter((gap) => gap > 0));

  return {
    points: points.map(({ time, flux, normalized, error, quality }) => ({ time, flux, normalized, error: error ?? null, quality: quality ?? null })),
    pointCount: points.length,
    rejectedQualityCount,
    searchPointCount: searchPoints.length,
    searchWasSampled: searchPoints.length !== points.length,
    periodTrialCount: search.trialCount,
    periodGridLimited: search.gridLimited,
    requestedPeriodTrials: search.requestedTrials || search.trialCount,
    spanDays,
    cadenceDays,
    baselineFlux: referenceFlux,
    depthFraction: depth,
    depthPpm: depth * 1e6,
    noisePpm: robustNoise * 1e6,
    snr,
    eventCount,
    hasRepeatedTransit,
    candidate,
    status: candidate ? "Promising periodic transit signal — independent vetting required" :
      hasRepeatedTransit && falseAlarm && falseAlarm.probability > 0.05 ? "Periodic dip found, but the permutation diagnostic is inconclusive" :
      hasRepeatedTransit ? "Repeating transit-like dip found; inspect the signal and window function" :
      eventCount === 1 ? "Single dip only; orbital period cannot be established" :
      "No convincing repeated transit found",
    periodDays: hasRepeatedTransit ? best.period : null,
    epoch: hasRepeatedTransit ? best.epoch : null,
    durationHours: hasRepeatedTransit ? best.durationHours : null,
    depthUncertainty: hasRepeatedTransit ? best.depthError : null,
    radiusEarth,
    stellarRadiusSolar,
    bestPeriodScore: best ? best.score : null,
    falseAlarmProbability: falseAlarm?.probability ?? null,
    falseAlarmTrials: falseAlarm?.trials ?? 0,
    falseAlarmExceedances: falseAlarm?.exceedances ?? null,
    falseAlarmResolution: falseAlarm?.resolution ?? null,
    falseAlarmSampleCount: falseAlarm?.sampleCount ?? null,
    falseAlarmMethod: falseAlarm?.method ?? null,
    falseAlarmLimitations: falseAlarm?.limitations ?? null,
    bestDurationHours: best ? best.durationHours : null,
    durationsSearchedHours: search.durationsHours || [],
    frequencyStep: search.frequencyStep || null
  };
}
export function foldLightCurve(points, period, epoch) {
  if (!(period > 0)) return [];
  return points.map((point) => ({
    phase: wrapPhase((point.time - epoch) / period + 0.5) - 0.5,
    normalized: point.normalized ?? point.flux,
    time: point.time
  })).sort((a, b) => a.phase - b.phase);
}
