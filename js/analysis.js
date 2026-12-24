// Weighted, phase-binned Box Least Squares (BLS) transit search.
// Method follows the periodic box model and weighted least-squares objective
// described by Kovacs, Zucker & Mazeh (2002) and Astropy's BLS documentation.
// This browser implementation is an approximation, not Astropy-equivalent code.
import { median, quantile, estimateRobustNoise, resampleMovingBlocks, wilsonUpperBound } from "./statistics.js";
import { prepareLightCurve } from "./data-preparation.js";
import { detrendLightCurve } from "./detrend.js";
import { fitTransitModel as runPhysicalTransitFit } from "./transit-fit.js";

export { median } from "./statistics.js";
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
    // The statistic is a per-event median, not a single cadence. Its standard
    // error is approximately 1.2533 sigma/sqrt(n) for independent Gaussian
    // samples; applying 3 × cadence noise directly under-counts real events.
    const medianNoise = values.length === 2
      ? noise / Math.SQRT2
      : 1.2533141373155 * noise / Math.sqrt(values.length);
    // Event count is a coverage/consistency diagnostic, not an independent
    // 3-sigma detection in each orbit. The global BLS score is the combined
    // periodic statistic; requiring 3-sigma per event would reject shallow
    // planets whose individual long-cadence transits are below single-event SNR.
    if (baseline - eventMedian > Math.max(medianNoise, expectedDepth * 0.25, 1e-6)) events += 1;
  }
  return events;
}
function countObservedTransitOpportunities(points, period, epoch, durationDays) {
  const halfPhase = durationDays / period / 2;
  const byCycle = new Map();
  for (const point of points) {
    const cycle = Math.round((point.time - epoch) / period);
    const phaseDistance = Math.abs(wrapPhase((point.time - epoch) / period + 0.5) - 0.5);
    if (phaseDistance <= halfPhase) {
      byCycle.set(cycle, (byCycle.get(cycle) || 0) + 1);
    }
  }
  let opportunities = 0;
  for (const sampleCount of byCycle.values()) {
    if (sampleCount >= 2) opportunities += 1;
  }
  return opportunities;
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
    const elapsedCycles = (points[index].time - origin) / period;
    const phase = wrapPhase(elapsedCycles);
    const bin = Math.min(bins - 1, Math.floor(phase * bins));
    const weight = weights[index];
    const weightedFlux = points[index].normalized * weight;
    if (!Number.isFinite(elapsedCycles) || !Number.isFinite(phase) ||
        !Number.isFinite(weight) || weight < 0 || !Number.isFinite(weightedFlux)) {
      throw new RangeError("BLS phase or weighted flux exceeded the supported numeric range.");
    }
    sums[bin] += weightedFlux;
    weightSums[bin] += weight;
    counts[bin] += 1;
    totalY += weightedFlux;
    totalWeight += weight;
    if (!Number.isFinite(sums[bin]) || !Number.isFinite(weightSums[bin]) ||
        !Number.isFinite(totalY) || !Number.isFinite(totalWeight)) {
      throw new RangeError("BLS weighted accumulation exceeded the supported numeric range.");
    }
  }
  if (!(totalWeight > 0)) return null;
  const prefixY = new Float64Array(bins * 2 + 1);
  const prefixW = new Float64Array(bins * 2 + 1);
  const prefixN = new Uint32Array(bins * 2 + 1);
  for (let i = 0; i < bins * 2; i += 1) {
    const j = i % bins;
    prefixY[i + 1] = prefixY[i] + sums[j];
    prefixW[i + 1] = prefixW[i] + weightSums[j];
    prefixN[i + 1] = prefixN[i] + counts[j];
    if (!Number.isFinite(prefixY[i + 1]) || !Number.isFinite(prefixW[i + 1])) {
      throw new RangeError("BLS phase-bin prefix sums exceeded the supported numeric range.");
    }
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
      if (!Number.isFinite(depth) || !(depthError > 0) ||
          !Number.isFinite(depthError) || !Number.isFinite(snr)) {
        throw new RangeError("BLS depth or uncertainty is outside the supported numeric range.");
      }
      if (!best || snr > best.score) {
        const centerPhase = wrapPhase((start + width / 2) / bins);
        const effectiveDurationDays = width / bins * period;
        best = {
          period,
          epoch: origin + centerPhase * period,
          durationDays: effectiveDurationDays,
          durationHours: effectiveDurationDays * 24,
          requestedDurationDays: durationDays,
          requestedDurationHours: durationDays * 24,
          durationFraction: effectiveDurationDays / period,
          phaseBinWidth: width,
          phaseBinCount: bins,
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
function optionalPositiveNumberOption(options, name) {
  const raw = options?.[name];
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || !(value > 0)) {
    throw new RangeError(`BLS ${name} must be a finite positive number.`);
  }
  return value;
}

function searchBoxLeastSquares(points, noise, baseline, options = {}) {
  const span = points[points.length - 1].time - points[0].time;
  if (!(span > 0) || !Number.isFinite(span)) {
    throw new RangeError("BLS requires a finite positive observation time span.");
  }

  const cadenceDays = median(points.slice(1)
    .map((point, index) => point.time - points[index].time)
    .filter((gap) => gap > 0 && Number.isFinite(gap)));
  if (!(cadenceDays > 0) || !Number.isFinite(cadenceDays)) {
    throw new RangeError("BLS requires a finite positive observation cadence.");
  }

  const requestedMinPeriod = optionalPositiveNumberOption(options, "minPeriodDays");
  const requestedMaxPeriod = optionalPositiveNumberOption(options, "maxPeriodDays");
  const minPeriod = Math.max(requestedMinPeriod ?? cadenceDays * 4, cadenceDays * 2.5);
  const maxPeriod = Math.min(requestedMaxPeriod ?? Math.min(span / 2, 30), span / 2);
  if (!Number.isFinite(minPeriod) || !Number.isFinite(maxPeriod)) {
    throw new RangeError("BLS period limits are outside the supported numeric range.");
  }
  if (!(maxPeriod > minPeriod) || span <= 0) {
    return {
      best: null, trialCount: 0, refinementTrialCount: 0, totalTrialCount: 0,
      requestedTrials: 0, gridLimited: false, durationsHours: [], frequencyStep: null,
      recommendedFrequencyStep: null, refinedPeakCount: 0
    };
  }
  const minDurationHours = Math.max(0.5, cadenceDays * 24 * 1.25);
  const durationsHours = [0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 18, 24].filter((hours) => hours >= minDurationHours * 0.8);
  const searchDurations = durationsHours.length ? durationsHours : [minDurationHours];
  const weights = makeWeights(points, noise);
  const bins = Math.max(128, Math.min(1024, Number(options.bins) || 512));
  const origin = points[0].time;
  const lowFrequency = 1 / maxPeriod;
  const highFrequency = 1 / minPeriod;

  // Astropy's conservative BLS grid scales as min(duration) / baseline^2.
  // oversample here makes that frequency grid finer; the browser caps coarse
  // trials explicitly and reports the actual spacing whenever it is capped.
  const requestedOversample = optionalPositiveNumberOption(options, "oversample");
  const oversample = Math.max(2, requestedOversample ?? 5);
  const minimumDurationDays = minDurationHours / 24;
  const recommendedFrequencyStep = minimumDurationDays / (oversample * span * span);
  if (!(recommendedFrequencyStep > 0) || !Number.isFinite(recommendedFrequencyStep)) {
    throw new RangeError("BLS frequency spacing is outside the supported numeric range for this observation baseline.");
  }
  const requestedTrialValue = Math.ceil((highFrequency - lowFrequency) / recommendedFrequencyStep) + 1;
  if (!Number.isFinite(requestedTrialValue)) {
    throw new RangeError("BLS requested frequency grid cannot be represented safely.");
  }
  const requestedTrials = Math.max(2, requestedTrialValue);
  const maxTrials = Math.max(64, Math.min(8000, Math.floor(Number(options.maxPeriodTrials) || 6000)));
  const trialCount = Math.min(requestedTrials, maxTrials);
  const gridLimited = requestedTrials > trialCount;
  const coarseFrequencyStep = (highFrequency - lowFrequency) / (trialCount - 1);
  if (!(coarseFrequencyStep > 0) || !Number.isFinite(coarseFrequencyStep)) {
    throw new RangeError("BLS coarse frequency spacing is outside the supported numeric range.");
  }
  const evaluate = (frequency) => evaluatePeriod(points, weights, 1 / frequency, origin, bins, searchDurations, noise);
  const coarseResults = new Array(trialCount);

  for (let trial = 0; trial < trialCount; trial += 1) {
    const frequency = lowFrequency + coarseFrequencyStep * trial;
    coarseResults[trial] = {
      index: trial,
      frequency,
      result: evaluate(frequency)
    };
  }

  // Keep several separated local maxima. Refining only the single highest
  // coarse bin can miss the true peak when aliases compete or the coarse grid
  // is deliberately capped for browser performance.
  const localPeaks = [];
  for (let index = 0; index < coarseResults.length; index += 1) {
    const current = coarseResults[index];
    if (!current.result) continue;
    const left = index > 0 ? coarseResults[index - 1].result?.score ?? -Infinity : -Infinity;
    const right = index + 1 < coarseResults.length ? coarseResults[index + 1].result?.score ?? -Infinity : -Infinity;
    if (current.result.score >= left && current.result.score >= right) localPeaks.push(current);
  }
  if (!localPeaks.length) {
    const strongest = coarseResults.reduce((best, current) =>
      current.result && (!best || current.result.score > best.result.score) ? current : best, null);
    if (strongest) localPeaks.push(strongest);
  }
  localPeaks.sort((a, b) => b.result.score - a.result.score);

  const maxRefinementPeaks = Math.max(1, Math.min(24, Math.floor(Number(options.maxRefinementPeaks) || 16)));
  const peakSeparationBins = Math.max(2, Math.floor(Number(options.peakSeparationBins) || 3));
  // A true transit can have lower raw SNR than a window-function alias while
  // still appearing in more observed cycles. Rank a bounded pool of coarse
  // maxima by event coherence before deciding which peaks receive expensive
  // fine-frequency refinement.
  const coarsePeakPoolSize = Math.min(localPeaks.length, Math.max(48, maxRefinementPeaks * 8));
  const coarsePeakPool = localPeaks.slice(0, coarsePeakPoolSize);
  for (const peak of coarsePeakPool) {
    const events = countObservedEvents(
      points, peak.result.period, peak.result.epoch, peak.result.durationDays,
      noise, baseline, peak.result.depth
    );
    const opportunities = countObservedTransitOpportunities(
      points, peak.result.period, peak.result.epoch, peak.result.durationDays
    );
    const coverage = opportunities > 0 ? Math.min(1, events / opportunities) : 0;
    peak.coarseEvents = events;
    peak.coarseOpportunities = opportunities;
    peak.coarseEventCoverage = coverage;
    peak.coarseRankingScore = peak.result.score >= 4 && events >= 2
      ? peak.result.score * Math.sqrt(events * coverage)
      : 0;
  }
  coarsePeakPool.sort((left, right) =>
    right.coarseRankingScore - left.coarseRankingScore ||
    right.result.score - left.result.score
  );
  localPeaks.splice(0, coarsePeakPoolSize, ...coarsePeakPool);

  const selectedPeaks = [];
  for (const peak of localPeaks) {
    if (selectedPeaks.every((selected) => Math.abs(selected.index - peak.index) >= peakSeparationBins)) {
      selectedPeaks.push(peak);
      if (selectedPeaks.length >= maxRefinementPeaks) break;
    }
  }

  const configuredRefinementSteps = Math.max(8, Math.min(120, Math.floor(Number(options.refinementSteps) || 40)));
  // Adapt local refinement density to the coarse spacing and the requested
  // duration/baseline frequency resolution. The global grid remains marked
  // limited if the coarse scan was capped; local refinement cannot certify
  // peaks that the coarse scan never sampled.
  const requiredRefinementSteps = Number.isFinite(recommendedFrequencyStep) && recommendedFrequencyStep > 0
    ? Math.ceil(2 * coarseFrequencyStep / recommendedFrequencyStep)
    : configuredRefinementSteps;
  const refinementSteps = Math.max(
    configuredRefinementSteps,
    Math.min(120, Math.max(8, requiredRefinementSteps))
  );
  const refinementFrequencyStep = 2 * coarseFrequencyStep / refinementSteps;
  const refinementGridLimited = refinementFrequencyStep > recommendedFrequencyStep * (1 + 1e-12);
  const refinedCandidates = [];
  let refinementTrialCount = 0;
  for (const peak of selectedPeaks) {
    const refineLow = Math.max(lowFrequency, peak.frequency - coarseFrequencyStep);
    const refineHigh = Math.min(highFrequency, peak.frequency + coarseFrequencyStep);
    let peakBest = peak.result;
    for (let trial = 0; trial <= refinementSteps; trial += 1) {
      const frequency = refineLow + (refineHigh - refineLow) * trial / refinementSteps;
      const result = evaluate(frequency);
      refinementTrialCount += 1;
      if (result && (!peakBest || result.score > peakBest.score)) peakBest = result;
    }
    if (!peakBest) continue;
    const events = countObservedEvents(
      points, peakBest.period, peakBest.epoch, peakBest.durationDays,
      noise, baseline, peakBest.depth
    );
    const opportunities = countObservedTransitOpportunities(
      points, peakBest.period, peakBest.epoch, peakBest.durationDays
    );
    const eventCoverage = opportunities > 0
      ? Math.min(1, events / opportunities)
      : 0;
    // A high raw BLS SNR can be produced by a few coincident instrumental or
    // stellar dips. Discount peaks that explain only a small fraction of the
    // transit windows that the actual cadence/gaps made observable.
    // This is a ranking heuristic only; it is not a calibrated significance.
    peakBest.events = events;
    peakBest.observedTransitOpportunities = opportunities;
    peakBest.eventCoverage = eventCoverage;
    peakBest.rawScore = peakBest.score;
    peakBest.rankingScore = peakBest.score * Math.sqrt(events * eventCoverage);
    refinedCandidates.push(peakBest);
  }

  const repeatableCandidates = refinedCandidates
    .filter((candidate) => candidate.events >= 2 && candidate.observedTransitOpportunities >= 2)
    .sort((left, right) =>
      right.rankingScore - left.rankingScore ||
      right.rawScore - left.rawScore
    );
  const rawFallback = refinedCandidates.reduce((current, candidate) =>
    !current || candidate.rawScore > current.rawScore ? candidate : current, null);
  const best = repeatableCandidates[0] || rawFallback;
  const candidateSummaries = refinedCandidates
    .slice()
    .sort((left, right) =>
      right.rankingScore - left.rankingScore ||
      right.rawScore - left.rawScore
    )
    .slice(0, 6)
    .map((candidate) => ({
      periodDays: candidate.period,
      rawScore: candidate.rawScore,
      rankingScore: candidate.rankingScore,
      events: candidate.events,
      observedOpportunities: candidate.observedTransitOpportunities,
      eventCoverage: candidate.eventCoverage
    }));

  return {
    best,
    trialCount,
    refinementTrialCount,
    totalTrialCount: trialCount + refinementTrialCount,
    requestedTrials,
    gridLimited,
    durationsHours: searchDurations,
    frequencyStep: coarseFrequencyStep,
    recommendedFrequencyStep,
    refinedPeakCount: selectedPeaks.length,
    coarsePeakCountConsidered: coarsePeakPoolSize,
    refinementSteps,
    refinementFrequencyStep,
    refinementGridLimited,
    rankingMethod: "BLS SNR × sqrt(detected events × observed event coverage)",
    candidates: candidateSummaries
  };
}
function seededRandom(seedValue) {
  let seed = (Number(seedValue) || 20261222) >>> 0;
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}
function contiguousIndexSegments(points) {
  if (points.length < 2) return [[0, points.length]];
  const gaps = points.slice(1).map((point, index) => point.time - points[index].time).filter((gap) => gap > 0);
  const cadence = quantile(gaps, 0.25);
  const splitAt = Number.isFinite(cadence) && cadence > 0 ? cadence * 2.5 : Infinity;
  const segments = [];
  let start = 0;
  for (let index = 1; index < points.length; index += 1) {
    if (points[index].time - points[index - 1].time > splitAt) {
      if (index > start) segments.push([start, index]);
      start = index;
    }
  }
  if (points.length > start) segments.push([start, points.length]);
  return segments.length ? segments : [[0, points.length]];
}


const BOOTSTRAP_MIN_TRIALS_PER_BLOCK = 127;
const BOOTSTRAP_MAX_TRIALS_PER_BLOCK = 256;
const BOOTSTRAP_SCREENING_THRESHOLD = 0.05;
const BOOTSTRAP_FAMILY_Z = {
  1: 1.6448536269514722,
  2: 1.959963984540054,
  3: 2.128045234184984
};

function estimateMovingBlockExceedanceRate(points, noise, baseline, options = {}) {
  const trials = Math.max(0, Math.min(BOOTSTRAP_MAX_TRIALS_PER_BLOCK,
    Math.floor(Number(options.bootstrapTrialsPerBlock) || 0)));
  if (!trials || points.length < 60) return null;

  // The bootstrap removes the fitted box from the data, then resamples contiguous
  // residual blocks within observing segments. This keeps short-timescale
  // correlation better than shuffling individual cadences, although it is not
  // a calibrated survey false-alarm probability.
  const maxPoints = Math.max(300, Math.min(1800, Number(options.bootstrapMaxPoints) || 1800));
  const stride = Math.max(1, Math.ceil(points.length / maxPoints));
  const sample = stride === 1 ? points : points.filter((_, index) => index % stride === 0);
  if (sample.length < 60) return null;

  const searchOptions = {
    minPeriodDays: options.minPeriodDays,
    maxPeriodDays: options.maxPeriodDays,
    oversample: 4,
    maxPeriodTrials: 140,
    bins: 256,
    maxRefinementPeaks: 2,
    refinementSteps: 8
  };
  const observed = searchBoxLeastSquares(sample, noise, baseline, searchOptions).best;
  if (!observed || observed.events < 2) return null;

  const halfPhase = observed.durationDays / observed.period / 2;
  const residuals = sample.map((point) => {
    const phaseDistance = Math.abs(wrapPhase((point.time - observed.epoch) / observed.period + 0.5) - 0.5);
    const fittedFlux = phaseDistance <= halfPhase ? baseline - observed.depth : baseline;
    return point.normalized - fittedFlux;
  });
  const segments = contiguousIndexSegments(sample);
  const sampleCadenceDays = quantile(
    sample.slice(1).map((point, index) => point.time - sample[index].time).filter((gap) => gap > 0),
    0.25
  );
  // Test short-, medium- and period-range-sized residual blocks. The longest
  // scale is tied to the largest searched period so that the null ensemble
  // does not only preserve a few hours of correlation for multi-day searches.
  const maxBlockLength = Math.max(2, Math.floor(sample.length / 4));
  const requestedMaxPeriod = Number(options.maxPeriodDays);
  const periodSearchMaxDays = Math.min(
    Number.isFinite(requestedMaxPeriod) && requestedMaxPeriod > 0
      ? requestedMaxPeriod
      : (sample[sample.length - 1].time - sample[0].time) / 2,
    (sample[sample.length - 1].time - sample[0].time) / 2
  );
  const periodScaleLength = Number.isFinite(sampleCadenceDays) && sampleCadenceDays > 0
    ? Math.round(periodSearchMaxDays / sampleCadenceDays)
    : maxBlockLength;
  const blockLengths = [...new Set([6, 24, periodScaleLength]
    .map((length) => Math.max(2, Math.min(maxBlockLength, Math.floor(length)))))]
    .sort((left, right) => left - right);
  const familyWiseZ = BOOTSTRAP_FAMILY_Z[blockLengths.length] || BOOTSTRAP_FAMILY_Z[3];
  const random = seededRandom(options.bootstrapSeed);
  const blockResults = [];

  for (const requestedLength of blockLengths) {
    const blockLength = Math.min(requestedLength, Math.max(2, sample.length));
    let exceedances = 0;
    for (let trial = 0; trial < trials; trial += 1) {
      const shuffledResiduals = resampleMovingBlocks(residuals, segments, blockLength, random);
      const surrogate = sample.map((point, index) => ({
        ...point,
        normalized: baseline + shuffledResiduals[index]
      }));
      const nullBest = searchBoxLeastSquares(surrogate, noise, baseline, searchOptions).best;
      if (nullBest && nullBest.events >= 2 && nullBest.score >= observed.score) exceedances += 1;
    }
    blockResults.push({
      blockLengthSamples: blockLength,
      approximateSpanDays: Math.max(0, (blockLength - 1) * sampleCadenceDays),
      exceedances,
      surrogates: trials,
      exceedanceRate: (exceedances + 1) / (trials + 1),
      resolution: 1 / (trials + 1),
      familyWiseUpperBound95: wilsonUpperBound(exceedances, trials, familyWiseZ)
    });
  }
  const worst = blockResults.reduce((current, item) =>
    !current || item.exceedanceRate > current.exceedanceRate ? item : current, null);
  const upperBound95 = blockResults.reduce((maximum, item) =>
    Math.max(maximum, item.familyWiseUpperBound95), 0);
  const sufficientSurrogates = trials >= BOOTSTRAP_MIN_TRIALS_PER_BLOCK;
  return {
    exceedanceRate: worst.exceedanceRate,
    upperBound95,
    screeningThreshold: BOOTSTRAP_SCREENING_THRESHOLD,
    confidenceLevel: 0.95,
    familyWiseZ,
    sufficientSurrogates,
    requiredSurrogatesPerBlockLength: BOOTSTRAP_MIN_TRIALS_PER_BLOCK,
    surrogatesPerBlockLength: trials,
    worstScaleExceedances: worst.exceedances,
    totalSurrogates: trials * blockLengths.length,
    sampleCount: sample.length,
    sampleStride: stride,
    sampleCadenceDays,
    resolution: worst.resolution,
    blockLengths,
    blockResults,
    method: "Period-range-aware moving-block residual bootstrap (6-sample, 24-sample and longest-search-period scales; conservative maximum)",
    limitations: "The family-wise Wilson upper bound quantifies finite-surrogate uncertainty across the tested block scales. It does not make this residual bootstrap a calibrated survey false-alarm probability; block resampling may still miss long-lived stellar variability, evolving systematics, and non-stationary noise."
  };
}

function summarizeTransitDepth(points, selected, baseline, noise) {
  if (selected.length < 3) return null;
  const values = selected.map((point) => point.normalized);
  const depth = baseline - median(values);
  const uncertainty = noise * Math.sqrt(1 / selected.length + 1 / Math.max(20, points.length - selected.length));
  return {
    depth,
    uncertainty,
    significance: uncertainty > 0 ? depth / uncertainty : 0,
    count: selected.length
  };
}

function assessEclipsingBinarySignatures(points, best, noise, baseline) {
  if (!best || !(best.period > 0)) return { flags: [], oddEvenDepthSigma: null, secondaryDepth: null, secondaryDepthSigma: null };
  const halfPhase = best.durationDays / best.period / 2;
  const parity = [[], []];
  const secondary = [];
  const parityCycles = [new Set(), new Set()];

  for (const point of points) {
    const cycleValue = (point.time - best.epoch) / best.period;
    const cycle = Math.round(cycleValue);
    const phaseDistance = Math.abs(wrapPhase(cycleValue + 0.5) - 0.5);
    if (phaseDistance <= halfPhase) {
      const group = Math.abs(cycle % 2);
      parity[group].push(point);
      parityCycles[group].add(cycle);
    }
    const phase = wrapPhase(cycleValue);
    if (Math.abs(phase - 0.5) <= halfPhase) secondary.push(point);
  }

  const even = parityCycles[0].size >= 2 ? summarizeTransitDepth(points, parity[0], baseline, noise) : null;
  const odd = parityCycles[1].size >= 2 ? summarizeTransitDepth(points, parity[1], baseline, noise) : null;
  const oddEvenDepthSigma = even && odd
    ? Math.abs(even.depth - odd.depth) / Math.sqrt(even.uncertainty ** 2 + odd.uncertainty ** 2)
    : null;
  const secondarySummary = summarizeTransitDepth(points, secondary, baseline, noise);
  const secondaryDepthSigma = secondarySummary?.significance ?? null;
  const flags = [];
  if (Number.isFinite(oddEvenDepthSigma) && oddEvenDepthSigma >= 4.5) flags.push("ODD_EVEN_DEPTH_MISMATCH");
  if (secondarySummary && secondarySummary.depth > 0 &&
      secondaryDepthSigma >= 4.5 && secondarySummary.depth >= best.depth * 0.1) {
    flags.push("SECONDARY_ECLIPSE");
  }
  return {
    flags,
    oddEvenDepthSigma,
    evenDepth: even?.depth ?? null,
    oddDepth: odd?.depth ?? null,
    secondaryDepth: secondarySummary?.depth ?? null,
    secondaryDepthSigma,
    primaryEventsByParity: [parityCycles[0].size, parityCycles[1].size]
  };
}
export function analyzeLightCurve(inputPoints, options = {}) {
  const prepared = prepareLightCurve(inputPoints, options);
  const detrending = Number(options.detrendWindowDays) > 0
    ? detrendLightCurve(prepared.points, {
        windowDays: Number(options.detrendWindowDays),
        periodDays: options.protectPeriodDays,
        epoch: options.protectEpoch,
        durationHours: options.protectDurationHours,
        maskPadding: options.transitMaskPadding,
        gapFactor: options.detrendGapFactor,
        minWindowPoints: options.detrendMinWindowPoints
      })
    : { points: prepared.points, metadata: null };
  const points = detrending.points;
  const times = points.map((point) => point.time);
  const fluxes = points.map((point) => point.flux);
  const spanDays = times[times.length - 1] - times[0];
  if (!(spanDays > 0) || !Number.isFinite(spanDays)) {
    throw new RangeError("Observation times must span a finite, positive interval for period search.");
  }

  const referenceFlux = quantile(fluxes, 0.75);
  if (!(referenceFlux > 0) || !Number.isFinite(referenceFlux)) {
    throw new Error("The photometric reference flux must be finite and positive for transit analysis.");
  }

  for (const point of points) {
    const normalized = point.flux / referenceFlux;
    if (!Number.isFinite(normalized)) {
      throw new RangeError("Flux normalization produced a non-finite value; check the input flux scale and units.");
    }
    point.normalized = normalized;
    const normalizedError = Number.isFinite(point.error) && point.error > 0
      ? point.error / Math.abs(referenceFlux)
      : NaN;
    point.normalizedError = Number.isFinite(normalizedError) && normalizedError > 0
      ? normalizedError
      : null;
  }

  // Use the full-sample median as the robust out-of-transit location. Selecting
  // only the upper half and then treating it as a symmetric sample shifts this
  // baseline upward by ~0.674 sigma and biases event-depth/secondary-eclipse tests.
  const normalizedFlux = points.map((point) => point.normalized);
  const normalizedErrors = points.map((point) => point.normalizedError).filter(Number.isFinite);
  const noiseEstimate = estimateRobustNoise(normalizedFlux, normalizedErrors);
  const baseline = noiseEstimate.center;
  const robustNoise = noiseEstimate.sigma;
  if (!Number.isFinite(baseline) || !(robustNoise > 0) || !Number.isFinite(robustNoise)) {
    throw new RangeError("BLS requires a finite baseline and a finite positive noise estimate.");
  }

  const searchStride = Math.max(1, Math.ceil(points.length / 12000));
  const searchPoints = searchStride === 1 ? points : points.filter((_, index) => index % searchStride === 0);
  const search = searchBoxLeastSquares(searchPoints, robustNoise, baseline, options);
  const best = search.best;
  const shallowest = quantile(normalizedFlux, 0.02);
  const singleDipDepth = Math.max(0, baseline - shallowest);
  // A sub-4σ box score is too weak to call a repeating transit, even when
  // random noise happens to create two or more apparently dim event windows.
  // The 7.1σ candidate threshold below remains a separate, stricter gate.
  const hasRepeatedTransit = Boolean(best && best.events >= 2 && best.score >= 4);
  const depth = hasRepeatedTransit ? best.depth : singleDipDepth;
  const eventCount = hasRepeatedTransit ? best.events : (singleDipDepth > robustNoise * 3 ? 1 : 0);
  const snr = hasRepeatedTransit ? best.score : (depth > 0 ? depth / robustNoise : 0);
  const binaryDiagnostics = hasRepeatedTransit
    ? assessEclipsingBinarySignatures(points, best, robustNoise, baseline)
    : { flags: [], oddEvenDepthSigma: null, secondaryDepth: null, secondaryDepthSigma: null };
  const nullDiagnostic = hasRepeatedTransit
    ? estimateMovingBlockExceedanceRate(searchPoints, robustNoise, baseline, options)
    : null;

  // Do not promote a signal when the red-noise diagnostic was skipped or
  // could not be estimated. Missing significance evidence is not a pass.
  const candidate = hasRepeatedTransit && !search.gridLimited && !search.refinementGridLimited &&
    snr >= 7.1 && binaryDiagnostics.flags.length === 0 &&
    Boolean(nullDiagnostic) && nullDiagnostic.sufficientSurrogates &&
    nullDiagnostic.upperBound95 <= BOOTSTRAP_SCREENING_THRESHOLD;
  const stellarRadiusSolar = Math.max(0.05, Number(options.stellarRadiusSolar) || 1);
  const radiusEarth = depth > 0 ? Math.sqrt(depth) * 109.1 * stellarRadiusSolar : null;
  const gaps = [];
  for (let index = 1; index < times.length; index += 1) gaps.push(times[index] - times[index - 1]);
  const cadenceDays = median(gaps.filter((gap) => gap > 0));

  const result = {
    points: points.map(({ time, flux, normalized, error, quality, rawFlux, rawError, trend }) => ({ time, flux, normalized, error: error ?? null, quality: quality ?? null, rawFlux: rawFlux ?? null, rawError: rawError ?? null, trend: trend ?? null })),
    inputCount: prepared.inputCount,
    pointCount: points.length,
    rejectedInvalidCount: prepared.rejectedInvalidCount,
    rejectedQualityCount: prepared.rejectedQualityCount,
    duplicateCount: prepared.duplicateCount,
    detrending: detrending.metadata,
    searchPointCount: searchPoints.length,
    searchWasSampled: searchStride > 1,
    periodTrialCount: search.trialCount,
    periodRefinementTrialCount: search.refinementTrialCount || 0,
    periodTotalTrialCount: search.totalTrialCount || search.trialCount,
    refinedPeakCount: search.refinedPeakCount || 0,
    coarsePeakCountConsidered: search.coarsePeakCountConsidered || 0,
    periodGridLimited: search.gridLimited,
    requestedPeriodTrials: search.requestedTrials || search.trialCount,
    periodEventCoverage: best?.eventCoverage ?? null,
    periodObservedOpportunities: best?.observedTransitOpportunities ?? 0,
    periodRankingScore: best?.rankingScore ?? null,
    periodRankingMethod: search.rankingMethod || "raw BLS SNR",
    periodRefinementSteps: search.refinementSteps || 0,
    periodRefinementFrequencyStep: search.refinementFrequencyStep ?? null,
    periodRefinementGridLimited: Boolean(search.refinementGridLimited),
    periodSearchCandidates: search.candidates || [],
    spanDays,
    cadenceDays,
    baselineFlux: referenceFlux,
    baselineNormalized: baseline,
    depthFraction: depth,
    depthPpm: depth * 1e6,
    noisePpm: robustNoise * 1e6,
    observedNoisePpm: noiseEstimate.observedSigma * 1e6,
    quotedNoiseFloorPpm: noiseEstimate.quotedErrorMedian * 1e6,
    noiseEstimator: noiseEstimate.method,
    snr,
    eventCount,
    eventCountDefinition: "Transit windows with at least two sampled observations whose event median is below baseline by at least the larger of one median standard error or 25% of the folded transit depth; this is a coverage/consistency count, not independent per-event confirmation.",
    hasRepeatedTransit,
    candidate,
    status: binaryDiagnostics.flags.includes("ODD_EVEN_DEPTH_MISMATCH") || binaryDiagnostics.flags.includes("SECONDARY_ECLIPSE")
      ? "Possible eclipsing-binary signature — do not treat as a planet candidate" :
      candidate ? "Promising periodic transit signal — independent vetting required" :
      hasRepeatedTransit && search.gridLimited ? "Period-search grid was capped; candidate screening is withheld until the search range or trial budget is refined" :
      hasRepeatedTransit && search.refinementGridLimited ? "Local period-peak refinement did not reach the requested frequency spacing; candidate screening is withheld" :
      hasRepeatedTransit && nullDiagnostic &&
        (!nullDiagnostic.sufficientSurrogates || nullDiagnostic.upperBound95 > BOOTSTRAP_SCREENING_THRESHOLD)
        ? "Periodic dip found, but the red-noise bootstrap upper confidence bound is not below the 5% screening threshold" :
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
    bootstrapExceedanceRate: nullDiagnostic?.exceedanceRate ?? null,
    bootstrapUpperBound95: nullDiagnostic?.upperBound95 ?? null,
    bootstrapIsResolved: nullDiagnostic?.sufficientSurrogates ?? false,
    bootstrapRequiredSurrogatesPerBlock: nullDiagnostic?.requiredSurrogatesPerBlockLength ?? BOOTSTRAP_MIN_TRIALS_PER_BLOCK,
    bootstrapScreeningThreshold: nullDiagnostic?.screeningThreshold ?? BOOTSTRAP_SCREENING_THRESHOLD,
    bootstrapConfidenceLevel: nullDiagnostic?.confidenceLevel ?? null,
    bootstrapFamilyWiseZ: nullDiagnostic?.familyWiseZ ?? null,
    bootstrapSurrogatesPerBlock: nullDiagnostic?.surrogatesPerBlockLength ?? 0,
    bootstrapWorstScaleExceedances: nullDiagnostic?.worstScaleExceedances ?? null,
    bootstrapResolution: nullDiagnostic?.resolution ?? null,
    bootstrapSampleCount: nullDiagnostic?.sampleCount ?? null,
    bootstrapSampleStride: nullDiagnostic?.sampleStride ?? 1,
    bootstrapSampleCadenceDays: nullDiagnostic?.sampleCadenceDays ?? null,
    bootstrapMethod: nullDiagnostic?.method ?? null,
    bootstrapLimitations: nullDiagnostic?.limitations ?? null,
    bootstrapTotalSurrogates: nullDiagnostic?.totalSurrogates ?? 0,
    bootstrapBlockLengths: nullDiagnostic?.blockLengths ?? [],
    bootstrapBlockResults: nullDiagnostic?.blockResults ?? [],
    eclipsingBinaryFlags: binaryDiagnostics.flags,
    oddEvenDepthSigma: binaryDiagnostics.oddEvenDepthSigma,
    evenTransitDepth: binaryDiagnostics.evenDepth ?? null,
    oddTransitDepth: binaryDiagnostics.oddDepth ?? null,
    secondaryDepth: binaryDiagnostics.secondaryDepth ?? null,
    secondaryDepthSigma: binaryDiagnostics.secondaryDepthSigma ?? null,
    primaryEventsByParity: binaryDiagnostics.primaryEventsByParity ?? [],
    bestDurationHours: best ? best.durationHours : null,
    requestedDurationHours: best ? best.requestedDurationHours : null,
    fittedPhaseBinWidth: best ? best.phaseBinWidth : null,
    phaseBinCount: best ? best.phaseBinCount : null,
    durationsSearchedHours: search.durationsHours || [],
    frequencyStep: search.frequencyStep || null,
    recommendedFrequencyStep: search.recommendedFrequencyStep || null
  };
  if (options.fitTransitModel === true && hasRepeatedTransit) {
    try {
      result.physicalFit = runPhysicalTransitFit(points, result, {
        ...options,
        exposureDurationDays: Number(options.exposureDurationDays) > 0
          ? Number(options.exposureDurationDays)
          : cadenceDays
      });
      result.physicalFitError = null;
    } catch (error) {
      result.physicalFit = null;
      result.physicalFitError = error?.message || "Physical transit fit failed.";
    }
  } else {
    result.physicalFit = null;
    result.physicalFitError = null;
  }
  return result;
}
export function foldLightCurve(points, period, epoch) {
  if (!(period > 0)) return [];
  return points.map((point) => ({
    phase: wrapPhase((point.time - epoch) / period + 0.5) - 0.5,
    normalized: point.normalized ?? point.flux,
    time: point.time
  })).sort((a, b) => a.phase - b.phase);
}
