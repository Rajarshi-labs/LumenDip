import test from "node:test";
import assert from "node:assert/strict";
import { detrendLightCurve } from "../js/detrend.js";
import { analyzeLightCurve } from "../js/analysis.js";
import { median } from "../js/statistics.js";

function seededNoise(count, amplitude = 0.0003, seed = 999) {
  let state = seed >>> 0;
  const noise = [];
  for (let index = 0; index < count; index += 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    noise.push((state / 4294967295 - 0.5) * 2 * amplitude);
  }
  return noise;
}

function makeTrendingTransitCurve() {
  const period = 3.4;
  const epoch = 1.7;
  const durationHours = 3.36;
  const depth = 0.01;
  const count = 3000;
  const noise = seededNoise(count);
  const points = [];
  for (let index = 0; index < count; index += 1) {
    const time = index * 0.02;
    const phase = ((time - epoch) / period) % 1;
    const wrapped = ((phase + 0.5) % 1 + 1) % 1 - 0.5;
    const inTransit = Math.abs(wrapped) <= durationHours / 24 / period / 2;
    const trend = 1 + 0.002 * (time / 60) + 0.003 * Math.sin(2 * Math.PI * time / 25);
    points.push({
      time,
      flux: trend * (1 - (inTransit ? depth : 0) + noise[index]),
      error: 0.0003,
      quality: 0
    });
  }
  return { points, period, epoch, durationHours, depth };
}

test("gap-aware detrending removes slow variability and preserves a masked transit", () => {
  const fixture = makeTrendingTransitCurve();
  const flattened = detrendLightCurve(fixture.points, {
    windowDays: 2,
    periodDays: fixture.period,
    epoch: fixture.epoch,
    durationHours: fixture.durationHours,
    maskPadding: 1.5
  });
  assert.equal(flattened.metadata.segmentCount, 1);
  assert.equal(flattened.metadata.protectedTransitMask, true);
  assert.ok(flattened.metadata.knotCount > 20);
  assert.equal(flattened.points.length, fixture.points.length);
  assert.ok(flattened.points.every((point) => Number.isFinite(point.trend) && point.trend > 0));

  const inTransit = [];
  const outOfTransit = [];
  for (const point of flattened.points) {
    const phase = ((point.time - fixture.epoch) / fixture.period) % 1;
    const wrapped = ((phase + 0.5) % 1 + 1) % 1 - 0.5;
    if (Math.abs(wrapped) <= fixture.durationHours / 24 / fixture.period / 2) inTransit.push(point.flux);
    else outOfTransit.push(point.flux);
  }
  const recoveredDepth = 1 - median(inTransit) / median(outOfTransit);
  assert.ok(Math.abs(recoveredDepth - fixture.depth) < 0.0015,
    `the detrended transit depth should remain near 1%; got ${(recoveredDepth * 100).toFixed(3)}%`);

  const result = analyzeLightCurve(fixture.points, {
    minPeriodDays: 3.2,
    maxPeriodDays: 3.6,
    detrendWindowDays: 2,
    protectPeriodDays: fixture.period,
    protectEpoch: fixture.epoch,
    protectDurationHours: fixture.durationHours,
    bootstrapTrialsPerBlock: 0
  });
  assert.ok(result.periodDays);
  assert.ok(Math.abs(result.periodDays - fixture.period) < 0.03);
  assert.equal(result.detrending.method, "gap-aware running robust median with linear interpolation");
});

test("protected transit masks expand undersized trend windows to preserve out-of-transit baseline samples", () => {
  const fixture = makeTrendingTransitCurve();
  const flattened = detrendLightCurve(fixture.points, {
    windowDays: 0.1,
    periodDays: fixture.period,
    epoch: fixture.epoch,
    durationHours: fixture.durationHours,
    maskPadding: 1.5
  });
  const minimumWindow = fixture.durationHours / 24 * 6;
  assert.ok(Math.abs(flattened.metadata.windowDays - minimumWindow) < 1e-12);
  const inTransit = [];
  const outOfTransit = [];
  for (const point of flattened.points) {
    const phase = ((point.time - fixture.epoch) / fixture.period) % 1;
    const wrapped = ((phase + 0.5) % 1 + 1) % 1 - 0.5;
    if (Math.abs(wrapped) <= fixture.durationHours / 24 / fixture.period / 2) inTransit.push(point.flux);
    else outOfTransit.push(point.flux);
  }
  const recoveredDepth = 1 - median(inTransit) / median(outOfTransit);
  assert.ok(Math.abs(recoveredDepth - fixture.depth) < 0.0015,
    `the transit should remain preserved under the minimum protected trend window; got ${recoveredDepth}`);
});

test("detrending separates observing segments and never interpolates a trend across a long gap", () => {
  const points = [];
  for (let index = 0; index < 600; index += 1) {
    const time = index * 0.02;
    const trend = 1 + 0.004 * Math.sin(time * 0.6);
    points.push({ time, flux: trend, error: 0.0002 });
  }
  for (let index = 0; index < 600; index += 1) {
    const time = 30 + index * 0.02;
    const trend = 1.2 + 0.006 * Math.sin(time * 0.5);
    points.push({ time, flux: trend, error: 0.0003 });
  }
  const flattened = detrendLightCurve(points, { windowDays: 1.5 });
  assert.equal(flattened.metadata.segmentCount, 2);
  const firstSegmentMedian = median(flattened.points.slice(0, 600).map((point) => point.flux));
  const secondSegmentMedian = median(flattened.points.slice(600).map((point) => point.flux));
  assert.ok(Math.abs(firstSegmentMedian - secondSegmentMedian) < 0.01,
    "independent segment baselines should flatten to the same reference level");
  assert.ok(flattened.points.every((point) => point.time < 12 || point.time > 29));
});

test("short segments use a constant robust baseline instead of an unstable trend", () => {
  const points = Array.from({ length: 12 }, (_, index) => ({
    time: index * 0.02,
    flux: 1 + index * 0.001,
    error: 0.0001
  }));
  const flattened = detrendLightCurve(points, { windowDays: 2 });
  assert.equal(flattened.metadata.fallbackSegments, 1);
  assert.ok(flattened.points.every((point) => Number.isFinite(point.trend) && point.trend > 0));
  assert.ok(flattened.points.every((point) => Number.isFinite(point.flux)));
});

test("detrending scales reported flux uncertainty by the same local trend", () => {
  const points = Array.from({ length: 500 }, (_, index) => {
    const time = index * 0.02;
    const trend = 1 + 0.002 * time;
    return { time, flux: trend, error: 0.001 * trend };
  });
  const flattened = detrendLightCurve(points, { windowDays: 1 });
  assert.ok(flattened.points.every((point) =>
    Math.abs(point.error - point.rawError * flattened.metadata.referenceTrend / point.trend) < 1e-12
  ), "flux uncertainty must be scaled by the same local multiplicative detrending factor");
  assert.ok(flattened.points.every((point) => Number.isFinite(point.rawFlux) && Number.isFinite(point.rawError)));
});
