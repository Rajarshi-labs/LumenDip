import { parseLightCurve } from "../js/parser.js";
import test from "node:test";
import assert from "node:assert/strict";
import { analyzeLightCurve } from "../js/analysis.js";
import { prepareLightCurve } from "../js/data-preparation.js";
import { estimateRobustNoise, median, quantile, resampleMovingBlocks } from "../js/statistics.js";

function seededNormalSeries(count, sigma, seed = 45) {
  let state = seed >>> 0;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return (state + 0.5) / 4294967296;
  };
  const values = [];
  while (values.length < count) {
    const u1 = Math.max(random(), 1e-12);
    const u2 = random();
    const radius = Math.sqrt(-2 * Math.log(u1));
    values.push(sigma * radius * Math.cos(2 * Math.PI * u2));
    if (values.length < count) values.push(sigma * radius * Math.sin(2 * Math.PI * u2));
  }
  return values.slice(0, count);
}

test("full-sample MAD recovers the standard deviation of Gaussian photometric noise", () => {
  const sigma = 0.001;
  const values = seededNormalSeries(10000, sigma);
  const estimate = estimateRobustNoise(values);
  assert.ok(Math.abs(estimate.observedSigma / sigma - 1) < 0.04,
    `expected calibrated sigma near ${sigma}, got ${estimate.observedSigma}`);
  assert.equal(estimate.sampleCount, values.length);
});

test("full-sample MAD remains robust to a small one-sided transit-like outlier population", () => {
  const sigma = 0.001;
  const values = seededNormalSeries(10000, sigma);
  for (let index = 0; index < 200; index += 1) values[index] -= 0.02;
  const estimate = estimateRobustNoise(values);
  assert.ok(Math.abs(estimate.observedSigma / sigma - 1) < 0.08,
    `one-sided low-duty outliers should not collapse or dominate the noise estimate; got ${estimate.observedSigma}`);
});

test("quoted photometric uncertainty provides a floor when observed scatter is smaller", () => {
  const values = Array(200).fill(1);
  const errors = Array(200).fill(0.002);
  const estimate = estimateRobustNoise(values, errors);
  assert.equal(estimate.observedSigma, 0);
  assert.equal(estimate.quotedErrorMedian, 0.002);
  assert.equal(estimate.sigma, 0.002);
});

test("analysis baseline is the full-sample median rather than the upper-half median", () => {
  const noise = seededNormalSeries(6000, 0.001, 101);
  const points = noise.map((value, index) => ({ time: index * 0.02, flux: 1 + value }));
  const result = analyzeLightCurve(points, {
    minPeriodDays: 1000,
    maxPeriodDays: 2000,
    bootstrapTrialsPerBlock: 0
  });
  const empiricalMedian = median(noise);
  const empiricalUpperQuartile = quantile(noise, 0.75);
  const expectedNormalizedMedian = (1 + empiricalMedian) / (1 + empiricalUpperQuartile);
  assert.ok(Math.abs(result.baselineNormalized - expectedNormalizedMedian) < 1e-12);
  assert.ok(Math.abs(result.noisePpm - 1000) < 50,
    `reported noise should match the injected 1,000 ppm scatter; got ${result.noisePpm} ppm`);
  assert.equal(result.noiseEstimator.includes("full-sample Gaussian-scaled MAD"), true);
});

test("preparation filters invalid and flagged rows before merging duplicate cadences", () => {
  const points = Array.from({ length: 12 }, (_, index) => ({
    time: index,
    flux: 1 + index * 0.0001,
    error: 0.001,
    quality: 0
  }));
  points.push({ time: 4, flux: 0.9, error: 0.001, quality: 1 });
  points.push({ time: 5, flux: NaN, quality: 0 });
  const prepared = prepareLightCurve(points, { excludeFlagged: true });
  assert.equal(prepared.inputCount, 14);
  assert.equal(prepared.rejectedInvalidCount, 1);
  assert.equal(prepared.rejectedQualityCount, 1);
  assert.equal(prepared.duplicateCount, 0,
    "the flagged duplicate is removed before the valid cadence is retained");
  assert.equal(prepared.points.length, 12);
  assert.equal(prepared.points.find((point) => point.time === 4).flux, 1.0004);
});

test("duplicate cadences combine inverse-variance values only when every uncertainty exists", () => {
  const points = Array.from({ length: 10 }, (_, index) => ({
    time: index,
    flux: 1,
    error: 0.001,
    quality: 0
  }));
  points.push({ time: 2, flux: 0.999, error: 0.002, quality: 0 });
  points.push({ time: 3, flux: 0.997, error: null, quality: 0 });
  const prepared = prepareLightCurve(points, { excludeFlagged: false });
  const inverseVariance = prepared.points.find((point) => point.time === 2);
  const arithmeticMean = prepared.points.find((point) => point.time === 3);
  assert.ok(Math.abs(inverseVariance.flux - 0.9998) < 1e-12);
  assert.ok(Math.abs(inverseVariance.error - Math.sqrt(1 / 1_250_000)) < 1e-12);
  assert.ok(Math.abs(arithmeticMean.flux - 0.9985) < 1e-12);
  assert.equal(arithmeticMean.error, null);
  assert.equal(prepared.duplicateCount, 2);
});

test("quality bitmasks are OR-combined instead of numerically maximized", () => {
  const points = Array.from({ length: 10 }, (_, index) => ({
    time: index,
    flux: 1,
    quality: 0
  }));
  points.push({ time: 2, flux: 1.001, quality: 1 });
  points.push({ time: 2, flux: 0.999, quality: 4 });
  const prepared = prepareLightCurve(points, { excludeFlagged: false });
  assert.equal(prepared.points.find((point) => point.time === 2).quality, 5);
  assert.equal(prepared.duplicateCount, 2);
});

test("text parser rejects blank timestamps instead of coercing them to zero", () => {
  const rows = ["time,flux,flux_err,quality"];
  for (let index = 0; index < 12; index += 1) {
    rows.push(index === 4 ? ",1.002,0.001," : `${index},1.000,0.001,`);
  }
  const points = parseLightCurve(rows.join("\n"));
  assert.equal(points.length, 11);
  assert.equal(points.some((point) => point.time === 0), true);
  assert.equal(points.some((point) => point.time === 4), false);
  assert.ok(points.every((point) => point.quality === null),
    "blank quality cells are unknown, not a zero/clean bitmask");
});

test("text parser prioritizes observation time and flux over timing and uncertainty columns", () => {
  const rows = ["TIMEDEL,PDCSAP_FLUX_ERR,TIME,PDCSAP_FLUX,QUALITY"];
  for (let index = 0; index < 12; index += 1) {
    rows.push(`0.020,0.0002,${2457000 + index * 0.02},1.001,0`);
  }
  const points = parseLightCurve(rows.join("\n"));
  assert.equal(points.length, 12);
  assert.equal(points[0].time, 2457000);
  assert.equal(points[0].flux, 1.001);
  assert.equal(points[0].error, 0.0002);
  assert.equal(points[0].quality, 0);
});

test("text parser converts BTJD, BKJD and MJD columns to absolute day references", () => {
  const btjdRows = ["FLUX,BTJD_TDB,FLUX_ERR"];
  const mjdRows = ["MJD_UTC,FLUX"];
  const bkjdRows = ["BKJD,FLUX"];
  for (let index = 0; index < 12; index += 1) {
    btjdRows.push(`1.001,${1325 + index * 0.02},0.0002`);
    mjdRows.push(`${60000 + index * 0.02},1.001`);
    bkjdRows.push(`${5500 + index * 0.02},1.001`);
  }

  const btjd = parseLightCurve(btjdRows.join("\n"));
  const mjd = parseLightCurve(mjdRows.join("\n"));
  const bkjd = parseLightCurve(bkjdRows.join("\n"));

  assert.equal(btjd[0].time, 2458325);
  assert.equal(btjd[0].flux, 1.001);
  assert.equal(btjd[0].error, 0.0002);
  assert.equal(mjd[0].time, 2460000.5);
  assert.equal(bkjd[0].time, 2460333);
});

test("text parser applies explicit BJD/JD reference labels and preserves absolute JD", () => {
  const labelledRows = ["BJD - 2457000,FLUX"];
  const jdRows = ["JD,FLUX"];
  const customOffsetRows = ["relative_time,FLUX"];
  for (let index = 0; index < 12; index += 1) {
    labelledRows.push(`${1325 + index * 0.02},1.001`);
    jdRows.push(`${2457000 + index * 0.02},1.001`);
    customOffsetRows.push(`${100 + index * 0.02},1.001`);
  }

  assert.equal(parseLightCurve(labelledRows.join("\n"))[0].time, 2458325);
  assert.equal(parseLightCurve(jdRows.join("\n"))[0].time, 2457000);
  assert.equal(parseLightCurve(customOffsetRows.join("\n"), {
    timeOffsetDays: 2457000
  })[0].time, 2457100);
});

test("text parser refuses to treat an uncertainty-only column as measured flux", () => {
  const rows = ["TIME,FLUX_ERR,QUALITY"];
  for (let index = 0; index < 12; index += 1) {
    rows.push(`${2457000 + index * 0.02},0.0002,0`);
  }
  assert.throws(
    () => parseLightCurve(rows.join("\n")),
    /time, quality and uncertainty\/error columns cannot be used as the measured flux/
  );
});

test("text parser refuses to treat a quality-only column as measured flux", () => {
  const rows = ["TIME,QUALITY"];
  for (let index = 0; index < 12; index += 1) {
    rows.push(`${2457000 + index * 0.02},0`);
  }
  assert.throws(
    () => parseLightCurve(rows.join("\n")),
    /time, quality and uncertainty\/error columns cannot be used as the measured flux/
  );
});

test("explicit text-parser column indexes take precedence over inferred header names", () => {
  const rows = ["TIME,BJD,FLUX_ERR,FLUX"];
  for (let index = 0; index < 12; index += 1) {
    rows.push(`${2457000 + index},${index * 0.02},0.0002,1.001`);
  }
  const points = parseLightCurve(rows.join("\n"), {
    timeColumn: 1,
    fluxColumn: 3,
    errorColumn: 2
  });
  assert.equal(points[0].time, 0);
  assert.equal(points[0].flux, 1.001);
  assert.equal(points[0].error, 0.0002);
});

test("moving-block residual resampling preserves observing-segment boundaries", () => {
  const residuals = [1, 2, 3, 4, 5, 6, 100, 101, 102, 103, 104, 105];
  const segments = [[0, 6], [6, 12]];
  let seed = 77;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const result = resampleMovingBlocks(residuals, segments, 3, random);
  assert.equal(result.length, residuals.length);
  assert.ok(Array.from(result.slice(0, 6)).every((value) => value >= 1 && value <= 6),
    "the first segment must only draw residuals from the first observing segment");
  assert.ok(Array.from(result.slice(6, 12)).every((value) => value >= 100 && value <= 105),
    "the second segment must only draw residuals from the second observing segment");
});

test("moving-block resampling handles single-cadence segments without dropping them", () => {
  const residuals = [1, 2, 100, 4, 5];
  const segments = [[0, 2], [2, 3], [3, 5]];
  const result = resampleMovingBlocks(residuals, segments, 4, () => 0);
  assert.deepEqual(Array.from(result), [1, 2, 100, 4, 5]);
});

test("canonical preparation rejects blank direct-input time and flux values", () => {
  const points = Array.from({ length: 12 }, (_, index) => ({
    time: index,
    flux: 1,
    quality: 0
  }));
  points[1].time = "";
  points[2].flux = "   ";
  points[3].quality = "   ";
  const prepared = prepareLightCurve(points, { excludeFlagged: false });
  assert.equal(prepared.rejectedInvalidCount, 2);
  assert.equal(prepared.points.length, 10);
  assert.equal(prepared.points.find((point) => point.time === 3).quality, null,
    "a blank quality value must remain unknown instead of becoming quality zero");
});

test("duplicate inverse-variance averaging avoids overflow for large finite flux values", () => {
  const points = Array.from({ length: 10 }, (_, index) => ({
    time: index,
    flux: index === 0 ? 9e307 : 1,
    error: index === 0 ? 1 : 0.001
  }));
  points.push(
    { time: 0, flux: 9e307, error: 1 },
    { time: 0, flux: 9e307, error: 1 },
    { time: 0, flux: 9e307, error: 1 }
  );

  const prepared = prepareLightCurve(points, { excludeFlagged: false });
  const merged = prepared.points.find((point) => point.time === 0);
  assert.equal(merged.flux, 9e307);
  assert.ok(Number.isFinite(merged.flux));
  assert.ok(Number.isFinite(merged.error) && merged.error > 0);
});

test("duplicate arithmetic averaging avoids overflow for large finite flux values", () => {
  const points = Array.from({ length: 10 }, (_, index) => ({
    time: index,
    flux: index === 0 ? 9e307 : 1
  }));
  points.push(
    { time: 0, flux: 9e307 },
    { time: 0, flux: 9e307 },
    { time: 0, flux: 9e307 }
  );

  const prepared = prepareLightCurve(points, { excludeFlagged: false });
  const merged = prepared.points.find((point) => point.time === 0);
  assert.equal(merged.flux, 9e307);
  assert.equal(merged.error, null);
  assert.ok(Number.isFinite(merged.flux));
});

test("duplicate inverse-variance weights remain finite for extreme valid uncertainty scales", () => {
  const points = Array.from({ length: 10 }, (_, index) => ({
    time: index,
    flux: 1,
    error: 0.001
  }));
  points.push({ time: 0, flux: 9, error: 1e-300 });
  points[0].error = 1e300;
  const prepared = prepareLightCurve(points, { excludeFlagged: false });
  const merged = prepared.points.find((point) => point.time === 0);
  assert.equal(merged.flux, 9);
  assert.equal(merged.error, 1e-300);
  assert.ok(Number.isFinite(merged.flux) && Number.isFinite(merged.error));
});

test("text parsing enforces the configured observation cap before returning a partial curve", () => {
  const rows = ["time,flux"];
  for (let index = 0; index < 11; index += 1) rows.push(`${index},1.0`);
  assert.throws(
    () => parseLightCurve(rows.join("\n"), { maxPoints: 10 }),
    /configured point limit of 10/
  );
});

test("canonical preparation enforces a shared cap even when callers bypass file parsers", () => {
  const points = Array.from({ length: 11 }, (_, index) => ({ time: index, flux: 1 }));
  assert.throws(
    () => prepareLightCurve(points, { maxPoints: 10 }),
    /observation limit of 10/
  );
});
