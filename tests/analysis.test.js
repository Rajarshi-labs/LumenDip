import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseLightCurve } from "../js/parser.js";
import { analyzeLightCurve } from "../js/analysis.js";
import { wilsonUpperBound } from "../js/statistics.js";

test("parses CSV headers and sorts observations by time", () => {
  const input = "time,relative_flux,flux_error\n2,1.01,0.001\n0,1.00,0.001\n1,0.99,0.001\n3,1.02,0.001\n4,1.00,0.001\n5,1.00,0.001\n6,1.00,0.001\n7,1.00,0.001\n8,1.00,0.001\n9,1.00,0.001\n10,1.00,0.001\n";
  const points = parseLightCurve(input);
  assert.equal(points.length, 11);
  assert.equal(points[0].time, 0);
  assert.equal(points.at(-1).time, 10);
  assert.equal(points[0].error, 0.001);
});

test("parses whitespace-delimited data and ignores comments", () => {
  const rows = ["# sample data", ...Array.from({ length: 12 }, (_, i) => i + " " + (1 + i / 10000))].join("\n");
  assert.equal(parseLightCurve(rows).length, 12);
});

test("rejects files without enough valid time/flux pairs", () => {
  assert.throws(() => parseLightCurve("time,flux\n1,1\n2,1"), /At least 10|Could not find/);
});

test("recovers a repeated synthetic transit period", () => {
  const period = 3.2, epoch = 1.6, duration = 0.13, depth = 0.025;
  const points = [];
  for (let i = 0; i <= 1200; i += 1) {
    const time = i * 0.02;
    const phase = ((time - epoch) / period + 0.5) % 1;
    const distance = Math.abs(phase - 0.5);
    const dip = distance < duration / period / 2 ? depth : 0;
    const noise = 0.00015 * Math.sin(i * 1.71) + 0.00008 * Math.cos(i * 0.39);
    points.push({ time, flux: 1 - dip + noise });
  }
  const result = analyzeLightCurve(points, { minPeriodDays: 2.5, maxPeriodDays: 3.8, stellarRadiusSolar: 1 });
  assert.ok(result.periodDays, "expected a repeated period");
  assert.ok(Math.abs(result.periodDays - period) < 0.04, "period should be close to the injected value");
  assert.ok(result.eventCount >= 2);
  assert.ok(result.depthPpm > 10000 && result.depthPpm < 40000);
  assert.ok(result.radiusEarth > 10);
});

test("does not report an orbital period from a single transit", () => {
  const points = [];
  let seed = 7;
  for (let i = 0; i <= 400; i += 1) {
    const time = i * 0.01;
    const dip = Math.abs(time - 2) < 0.08 ? 0.02 : 0;
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = ((seed / 4294967295) - 0.5) * 0.0002;
    points.push({ time, flux: 1 - dip + noise });
  }
  const result = analyzeLightCurve(points, { minPeriodDays: 0.4, maxPeriodDays: 1.9 });
  assert.equal(result.periodDays, null);
  assert.equal(result.hasRepeatedTransit, false);
});


test("does not label a noisy flat series as a transit candidate", (t) => {
  const points = [];
  let seed = 21;
  for (let i = 0; i <= 600; i += 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = ((seed / 4294967295) - 0.5) * 0.001;
    points.push({ time: i * 0.02, flux: 1 + noise });
  }
  const result = analyzeLightCurve(points, { minPeriodDays: 0.5, maxPeriodDays: 4 });
  t.diagnostic("Noisy-flat BLS selection: " + JSON.stringify({
    period: result.periodDays,
    events: result.eventCount,
    opportunities: result.periodObservedOpportunities,
    coverage: result.periodEventCoverage,
    rawScore: result.bestPeriodScore,
    candidates: result.periodSearchCandidates
  }));
  assert.equal(result.candidate, false);
  assert.equal(result.hasRepeatedTransit, false);
});


test("the checked-in sample dataset parses and recovers its injected period", () => {
  const sample = readFileSync(new URL("../sample_lightcurve.txt", import.meta.url), "utf8");
  const points = parseLightCurve(sample);
  assert.equal(points.length, 1251);
  const result = analyzeLightCurve(points, { minPeriodDays: 1, maxPeriodDays: 8, stellarRadiusSolar: 1 });
  assert.ok(result.periodDays);
  assert.ok(Math.abs(result.periodDays - 3.4) < 0.1);
  assert.ok(result.eventCount >= 2);
});


test("uses quality flags to exclude bad observations only when enabled", () => {
  const points = Array.from({ length: 20 }, (_, index) => ({
    time: index * 0.1,
    flux: 1 + (index % 4) * 0.0001,
    quality: index === 5 || index === 10 ? 1 : 0
  }));
  const filtered = analyzeLightCurve(points, { excludeFlagged: true, minPeriodDays: 0.5, maxPeriodDays: 1.5 });
  const all = analyzeLightCurve(points, { excludeFlagged: false, minPeriodDays: 0.5, maxPeriodDays: 1.5 });
  assert.equal(filtered.pointCount, 18);
  assert.equal(filtered.rejectedQualityCount, 2);
  assert.equal(all.pointCount, 20);
  assert.equal(all.rejectedQualityCount, 0);
});

test("weighted BLS returns a physically positive depth uncertainty and duration", () => {
  const period = 2.75, epoch = 1.375, depth = 0.012, durationHours = 2.5;
  const points = [];
  let seed = 123;
  for (let index = 0; index <= 1600; index += 1) {
    const time = index * 0.01;
    const phaseDistance = Math.abs((((time - epoch) / period + 0.5) % 1 + 1) % 1 - 0.5);
    const inTransit = phaseDistance < (durationHours / 24 / period) / 2;
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = ((seed / 4294967295) - 0.5) * 0.0004;
    points.push({ time, flux: 1 - (inTransit ? depth : 0) + noise, error: 0.0002 });
  }
  const result = analyzeLightCurve(points, { minPeriodDays: 2.2, maxPeriodDays: 3.3, stellarRadiusSolar: 0.9 });
  assert.ok(result.periodDays);
  assert.ok(Math.abs(result.periodDays - period) < 0.03);
  assert.ok(result.depthUncertainty > 0);
  assert.ok(result.durationHours > 0);
  assert.ok(result.bestPeriodScore > 7.1);
});


test("BLS period recovery is stable with an astronomical absolute time origin", () => {
  const period = 2.75;
  const origin = 2457000;
  const epoch = origin + 1.375;
  const durationHours = 2.5;
  const points = [];

  for (let index = 0; index <= 1600; index += 1) {
    const time = origin + index * 0.01;
    const phaseDistance = Math.abs((((time - epoch) / period + 0.5) % 1 + 1) % 1 - 0.5);
    const inTransit = phaseDistance < durationHours / 24 / period / 2;
    const noise = 0.00015 * Math.sin(index * 1.71) + 0.00008 * Math.cos(index * 0.39);
    points.push({ time, flux: 1 - (inTransit ? 0.012 : 0) + noise, error: 0.0002 });
  }

  const result = analyzeLightCurve(points, {
    minPeriodDays: 2.2,
    maxPeriodDays: 3.3,
    bootstrapTrialsPerBlock: 0
  });

  assert.ok(result.periodDays);
  assert.ok(Math.abs(result.periodDays - period) < 0.03);
  assert.ok(Number.isFinite(result.epoch));
  assert.ok(result.epoch > origin);
});

test("analysis rejects time spans and reference fluxes outside the supported physical range", () => {
  const overflowingSpan = Array.from({ length: 10 }, (_, index) => ({
    time: (index - 4.5) * 2e307,
    flux: 1
  }));
  assert.throws(
    () => analyzeLightCurve(overflowingSpan, { bootstrapTrialsPerBlock: 0 }),
    /finite, positive interval/
  );

  const negativeFlux = Array.from({ length: 20 }, (_, index) => ({
    time: index * 0.1,
    flux: -1 - index * 1e-5
  }));
  assert.throws(
    () => analyzeLightCurve(negativeFlux, { minPeriodDays: 0.5, maxPeriodDays: 1.5 }),
    /reference flux must be finite and positive/
  );
});

test("analysis rejects non-finite flux normalization before entering BLS", () => {
  const points = Array.from({ length: 30 }, (_, index) => ({
    time: index * 0.1,
    flux: index === 29 ? 1e308 : 1e-308
  }));
  assert.throws(
    () => analyzeLightCurve(points, { minPeriodDays: 0.5, maxPeriodDays: 1.5 }),
    /Flux normalization produced a non-finite value/
  );
});

test("BLS fails clearly when finite flux values overflow weighted accumulation", () => {
  const points = Array.from({ length: 30 }, (_, index) => ({
    time: index * 0.1,
    flux: index === 29 ? 1e308 : 1
  }));
  assert.throws(
    () => analyzeLightCurve(points, { minPeriodDays: 0.5, maxPeriodDays: 1.5 }),
    /BLS phase or weighted flux exceeded the supported numeric range/
  );
});

test("BLS rejects invalid explicit period-grid and oversampling options", () => {
  const points = Array.from({ length: 300 }, (_, index) => ({
    time: index * 0.02,
    flux: 1 + 0.0002 * Math.sin(index * 1.17)
  }));

  assert.throws(
    () => analyzeLightCurve(points, { minPeriodDays: NaN, maxPeriodDays: 2 }),
    /minPeriodDays must be a finite positive number/
  );
  assert.throws(
    () => analyzeLightCurve(points, { minPeriodDays: 0.5, maxPeriodDays: 0 }),
    /maxPeriodDays must be a finite positive number/
  );
  assert.throws(
    () => analyzeLightCurve(points, { minPeriodDays: 0.5, maxPeriodDays: 2, oversample: Infinity }),
    /oversample must be a finite positive number/
  );
});

test("reported transit duration matches the actual phase-bin width", () => {
  const period = 2.73;
  const durationHours = 2.2;
  const points = [];
  let seed = 161;
  for (let index = 0; index < 1800; index += 1) {
    const time = index * 0.01;
    const phase = ((time - 1.365) / period + 0.5) % 1;
    const inTransit = Math.abs((((phase + 0.5) % 1) + 1) % 1 - 0.5) < durationHours / 24 / period / 2;
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = ((seed / 4294967295) - 0.5) * 0.0004;
    points.push({ time, flux: 1 - (inTransit ? 0.01 : 0) + noise, error: 0.0002 });
  }
  const result = analyzeLightCurve(points, {
    minPeriodDays: 2.6,
    maxPeriodDays: 2.9,
    bins: 512,
    bootstrapTrialsPerBlock: 0
  });
  assert.ok(result.periodDays);
  assert.ok(result.fittedPhaseBinWidth >= 1);
  assert.ok(result.phaseBinCount >= 128);
  const quantizedHours = result.fittedPhaseBinWidth / result.phaseBinCount * result.periodDays * 24;
  assert.ok(Math.abs(result.durationHours - quantizedHours) < 1e-10);
  assert.ok(Number.isFinite(result.requestedDurationHours));
  assert.notEqual(result.durationHours, result.requestedDurationHours,
    "the fitted box duration must expose phase-bin quantization rather than report the input duration verbatim");
});

test("Wilson upper bounds remain conservative at the bootstrap screening threshold", () => {
  const familyWiseZForThreeScales = 2.128045234184984;
  assert.ok(wilsonUpperBound(0, 127, familyWiseZForThreeScales) < 0.05,
    "zero exceedances in 127 trials can resolve the 5% upper-bound threshold");
  assert.ok(wilsonUpperBound(1, 127, familyWiseZForThreeScales) < 0.05,
    "one exceedance in 127 trials remains below the conservative family-wise threshold");
  assert.ok(wilsonUpperBound(2, 127, familyWiseZForThreeScales) > 0.05,
    "two exceedances in 127 trials must fail the 5% upper-bound threshold");
  assert.throws(() => wilsonUpperBound(2, 1), /Wilson upper bound/);
});

test("moving-block residual bootstrap is reproducible across multiple correlation scales", () => {
  const period = 3.4, epoch = 1.7, depth = 0.035, duration = 0.14;
  const points = [];
  let seed = 17;
  for (let i = 0; i <= 900; i += 1) {
    const time = i * 0.02;
    const phaseDistance = Math.abs((((time - epoch) / period + 0.5) % 1 + 1) % 1 - 0.5);
    const inTransit = phaseDistance < duration / period / 2;
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = ((seed / 4294967295) - 0.5) * 0.001;
    points.push({ time, flux: 1 - (inTransit ? depth : 0) + noise, error: 0.0005 });
  }
  const options = { minPeriodDays: 2.5, maxPeriodDays: 4.2, bootstrapTrialsPerBlock: 8, bootstrapSeed: 77 };
  const first = analyzeLightCurve(points, options);
  const second = analyzeLightCurve(points, options);
  assert.ok(first.bootstrapExceedanceRate >= 1 / 9);
  assert.ok(first.bootstrapExceedanceRate <= 1);
  assert.equal(first.bootstrapSurrogatesPerBlock, 8);
  assert.equal(first.bootstrapResolution, 1 / 9);
  assert.deepEqual(first.bootstrapBlockLengths, [6, 24, 210],
    "the null ensemble must include a block scale tied to the longest searched period");
  assert.equal(first.bootstrapTotalSurrogates, 24);
  assert.match(first.bootstrapMethod, /period-range-aware moving-block residual bootstrap/i);
  assert.equal(first.bootstrapIsResolved, false,
    "eight surrogates per scale are intentionally insufficient for candidate screening");
  assert.ok(first.bootstrapUpperBound95 > 0.05);
  assert.ok(first.bootstrapBlockResults.every((item) =>
    Number.isFinite(item.familyWiseUpperBound95) && item.familyWiseUpperBound95 > 0.05));
  assert.equal(first.bootstrapExceedanceRate, second.bootstrapExceedanceRate);
  assert.equal(first.bootstrapWorstScaleExceedances, second.bootstrapWorstScaleExceedances);
  assert.deepEqual(first.bootstrapBlockResults, second.bootstrapBlockResults);
});


test("does not promote a repeated high-SNR signal when the BLS period grid is capped", () => {
  const period = 3.2;
  const epoch = 1.6;
  const duration = 0.13;
  const depth = 0.025;
  const points = [];
  let seed = 32026;
  for (let index = 0; index <= 1600; index += 1) {
    const time = index * 0.02;
    const phaseDistance = Math.abs((((time - epoch) / period + 0.5) % 1 + 1) % 1 - 0.5);
    const inTransit = phaseDistance < duration / period / 2;
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = ((seed / 4294967295) - 0.5) * 0.00016;
    points.push({ time, flux: 1 - (inTransit ? depth : 0) + noise, error: 0.00008 });
  }

  const result = analyzeLightCurve(points, {
    minPeriodDays: 3.1,
    maxPeriodDays: 3.3,
    maxPeriodTrials: 64,
    bins: 256,
    bootstrapTrialsPerBlock: 24,
    bootstrapSeed: 881
  });

  assert.equal(result.periodGridLimited, true, "the deliberately small trial budget must be reported");
  assert.equal(result.hasRepeatedTransit, true, "the strong synthetic transit should still be measured");
  assert.ok(result.snr >= 7.1, "the signal should exceed the heuristic depth-SNR threshold");
  assert.equal(result.eclipsingBinaryFlags.length, 0);
  assert.ok(result.bootstrapExceedanceRate <= 0.05,
    "the deterministic signal should satisfy the existing bootstrap gate");
  assert.equal(result.candidate, false, "incomplete period-grid coverage must block candidate promotion");
  assert.match(result.status, /period-search grid was capped/i);
});
