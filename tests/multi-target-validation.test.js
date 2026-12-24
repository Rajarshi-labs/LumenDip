import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { parseFitsLightCurve } from "../js/fits.js";
import { analyzeLightCurve } from "../js/analysis.js";
import { prepareLightCurve } from "../js/data-preparation.js";

const KEPLER8_FIXTURE = new URL("./fixtures/kepler-8-q1.fits", import.meta.url);
const KEPLER8_SHA256 = "5bc32df02be34ddacb6d95d5e2d0689623bae753f0d989639deeb4c1e5db61ed";
const KEPLER8_PERIOD_DAYS = 3.522498429;

function toArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function loadKepler8() {
  const bytes = readFileSync(KEPLER8_FIXTURE);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), KEPLER8_SHA256,
    "fixture checksum must match the recorded Kepler Q1 MAST product");
  const parsed = parseFitsLightCurve(toArrayBuffer(bytes), {
    excludeFlagged: false,
    fileName: "kplr006922244-2009166043257_llc.fits"
  });
  assert.equal(parsed.metadata.mission, "Kepler");
  assert.equal(parsed.metadata.fluxColumn, "PDCSAP_FLUX");
  assert.equal(parsed.metadata.qualityColumnPresent, true);
  assert.equal(parsed.metadata.timeReferenceKind, "BJD");
  assert.equal(parsed.metadata.timeSystem, "TDB");
  assert.equal(parsed.metadata.timeSystemConversionRequired, false);
  assert.equal(parsed.metadata.rejectedInvalidCount, 15,
    "invalid time/flux cadences must be separated from quality-flag exclusions");
  assert.equal(parsed.points.length, 1624);
  return parsed;
}

function injectBox(points, { period, epoch, durationHours, primaryDepth, secondaryDepth = 0 }) {
  const durationDays = durationHours / 24;
  return points.map((point) => {
    const cycle = (point.time - epoch) / period;
    const phase = ((cycle + 0.5) % 1 + 1) % 1 - 0.5;
    let factor = 1;
    if (Math.abs(phase) <= durationDays / (2 * period)) factor -= primaryDepth;
    if (secondaryDepth > 0) {
      const secondaryPhase = Math.abs((((cycle % 1) + 1) % 1) - 0.5);
      if (secondaryPhase <= durationDays / (2 * period)) factor -= secondaryDepth;
    }
    return { ...point, flux: point.flux * factor };
  });
}

function shuffle(values, seed = 911) {
  const copy = [...values];
  let state = seed >>> 0;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

test("real Kepler-8 Q1 FITS: verifies confirmed-planet period and mission quality mask", (t) => {
  const parsed = loadKepler8();
  assert.equal(parsed.points.length, 1624, "FITS parser should retain finite rows before quality filtering");
  assert.equal(parsed.metadata.rejectedInvalidCount, 15);
  const result = analyzeLightCurve(parsed.points, {
    minPeriodDays: 3.3,
    maxPeriodDays: 3.75,
    stellarRadiusSolar: 1.05,
    excludeFlagged: true,
    oversample: 5,
    maxPeriodTrials: 3500,
    bootstrapTrialsPerBlock: 0
  });

  assert.equal(result.pointCount, 1452, "Kepler Q1 benchmark uses the published SAP_QUALITY = 0 sample");
  assert.equal(result.rejectedQualityCount, 172, "non-zero SAP_QUALITY cadences are tracked separately from invalid rows");
  assert.ok(result.rejectedQualityCount >= 1);
  const periodErrorMinutes = Math.abs(result.periodDays - KEPLER8_PERIOD_DAYS) * 24 * 60;
  assert.ok(result.periodDays, "the real Kepler-8 data should recover its repeated transits");
  assert.ok(periodErrorMinutes < 5,
    `Kepler-8 period error should be below five minutes; got ${result.periodDays} d (${periodErrorMinutes.toFixed(2)} min)`);
  assert.ok(result.eventCount >= 7, "the Q1 time span should contain multiple observed Kepler-8 b transits");
  assert.ok(result.depthPpm > 5000 && result.depthPpm < 15000,
    "the recovered Kepler-8 transit should be a deep hot-Jupiter signal");
  assert.ok(result.durationHours >= 1 && result.durationHours <= 6);
  assert.ok(result.bestPeriodScore > 7.1);
  assert.equal(result.eclipsingBinaryFlags.length, 0,
    "the known planet should not trigger the basic odd/even or secondary-eclipse EB screens");

  t.diagnostic("Kepler-8 b / KIC 006922244, Q1 long cadence: " + JSON.stringify({
    rawRows: 1639,
    invalidRows: parsed.metadata.rejectedInvalidCount,
    finiteRows: parsed.points.length,
    rejectedQualitySamples: result.rejectedQualityCount,
    qualityZeroSamples: result.pointCount,
    recoveredPeriodDays: Number(result.periodDays.toFixed(7)),
    referencePeriodDays: KEPLER8_PERIOD_DAYS,
    periodErrorMinutes: Number(periodErrorMinutes.toFixed(2)),
    durationHours: Number(result.durationHours.toFixed(2)),
    eventCount: result.eventCount,
    depthPpm: Number(result.depthPpm.toFixed(2)),
    noisePpm: Number(result.noisePpm.toFixed(2)),
    depthUncertaintyPpm: Number((result.depthUncertainty * 1e6).toFixed(2)),
    blsScore: Number(result.bestPeriodScore.toFixed(2))
  }));
});

test("transit injection is recovered when added to real Kepler photometric noise", () => {
  const kepler10Bytes = readFileSync(new URL("./fixtures/kepler-10-q6.fits", import.meta.url));
  const expectedKepler10Hash = "24221fb7c7c43353de09eb3d0aabe1f58c80d8f8e64da5f7733b8e7a4bf94f3f";
  assert.equal(createHash("sha256").update(kepler10Bytes).digest("hex"), expectedKepler10Hash);
  const parsed = parseFitsLightCurve(toArrayBuffer(kepler10Bytes), { excludeFlagged: false });
  const clean = analyzeLightCurve(parsed.points, {
    minPeriodDays: 0.75,
    maxPeriodDays: 0.95,
    excludeFlagged: true,
    bootstrapTrialsPerBlock: 0
  }).points;
  const period = 2.37;
  const injected = injectBox(clean, {
    period,
    epoch: clean[0].time + 0.61,
    durationHours: 2.5,
    primaryDepth: 0.0005
  });
  const result = analyzeLightCurve(injected, {
    minPeriodDays: 2.2,
    maxPeriodDays: 2.55,
    excludeFlagged: true,
    bootstrapTrialsPerBlock: 0
  });
  assert.ok(result.periodDays, "the injected signal should be recovered from observed Kepler noise");
  assert.ok(Math.abs(result.periodDays - period) * 24 * 60 < 3,
    `injected period should recover within three minutes; got ${result.periodDays} d`);
  assert.ok(result.eventCount >= 5);
  assert.ok(result.depthPpm > 250 && result.depthPpm < 1000);
  assert.equal(result.candidate, false,
    "a transit with its red-noise diagnostic deliberately skipped must not receive a candidate screening label");
});

test("a primary/secondary eclipsing-binary impostor fails the odd/even consistency screen", () => {
  const parsed = loadKepler8();
  const clean = analyzeLightCurve(parsed.points, {
    minPeriodDays: 3.3,
    maxPeriodDays: 3.75,
    excludeFlagged: true,
    bootstrapTrialsPerBlock: 0
  }).points;
  const injected = injectBox(clean, {
    period: 2.4,
    epoch: clean[0].time + 0.73,
    durationHours: 3.2,
    primaryDepth: 0.02,
    secondaryDepth: 0.006
  });
  const result = analyzeLightCurve(injected, {
    minPeriodDays: 1.1,
    maxPeriodDays: 1.3,
    excludeFlagged: true,
    bootstrapTrialsPerBlock: 0
  });
  assert.ok(result.periodDays, "the EB control should produce a strong periodic eclipse signal");
  assert.ok(result.eclipsingBinaryFlags.includes("ODD_EVEN_DEPTH_MISMATCH"),
    "alternating primary and secondary eclipse depths must be flagged");
  assert.ok(result.oddEvenDepthSigma >= 4.5);
  assert.equal(result.candidate, false,
    "an odd/even EB signature must block the planet-candidate screening label");
  assert.match(result.status, /eclipsing-binary/i);
});

test("a significant half-phase secondary eclipse is flagged independently", () => {
  const parsed = loadKepler8();
  const clean = analyzeLightCurve(parsed.points, {
    minPeriodDays: 3.3,
    maxPeriodDays: 3.75,
    excludeFlagged: true,
    bootstrapTrialsPerBlock: 0
  }).points;
  const period = 2.4;
  const injected = injectBox(clean, {
    period,
    epoch: clean[0].time + 0.73,
    durationHours: 3.2,
    primaryDepth: 0.02,
    secondaryDepth: 0.015
  });
  const result = analyzeLightCurve(injected, {
    minPeriodDays: 2.2,
    maxPeriodDays: 2.6,
    excludeFlagged: true,
    bootstrapTrialsPerBlock: 0
  });
  assert.ok(result.periodDays, "the primary eclipse period should be recovered");
  assert.ok(Math.abs(result.periodDays - period) * 24 * 60 < 5);
  assert.ok(result.eclipsingBinaryFlags.includes("SECONDARY_ECLIPSE"),
    "a significant phase-0.5 eclipse must be reported even when odd/even depths are similar");
  assert.ok(result.secondaryDepthSigma >= 4.5);
  assert.equal(result.candidate, false);
  assert.match(result.status, /eclipsing-binary/i);
});

test("time-scrambled real Kepler data is a negative control, not a recovered planet", (t) => {
  const parsed = loadKepler8();
  const clean = analyzeLightCurve(parsed.points, {
    minPeriodDays: 3.3,
    maxPeriodDays: 3.75,
    excludeFlagged: true,
    bootstrapTrialsPerBlock: 0
  }).points;
  const fluxes = shuffle(clean.map((point) => point.flux), 20261222);
  const scrambled = clean.map((point, index) => ({ ...point, flux: fluxes[index] }));
  const result = analyzeLightCurve(scrambled, {
    minPeriodDays: 3.3,
    maxPeriodDays: 3.75,
    excludeFlagged: true,
    bootstrapTrialsPerBlock: 127,
    bootstrapSeed: 20261222
  });
  t.diagnostic("Scrambled Kepler-8 BLS result: " + JSON.stringify({
    period: result.periodDays,
    eventCount: result.eventCount,
    score: result.bestPeriodScore,
    coverage: result.periodEventCoverage,
    opportunities: result.periodObservedOpportunities,
    bootstrapExceedanceRate: result.bootstrapExceedanceRate,
    bootstrapUpperBound95: result.bootstrapUpperBound95,
    bootstrapIsResolved: result.bootstrapIsResolved,
    periodGridLimited: result.periodGridLimited,
    candidate: result.candidate,
    depthPpm: result.depthPpm,
    noisePpm: result.noisePpm,
    candidates: result.periodSearchCandidates
  }));
  const periodErrorMinutes = result.periodDays
    ? Math.abs(result.periodDays - KEPLER8_PERIOD_DAYS) * 24 * 60
    : Infinity;
  assert.ok(periodErrorMinutes > 5,
    "time scrambling must not recover the published Kepler-8 b period within five minutes; got " +
      result.periodDays + " d (" + periodErrorMinutes.toFixed(2) + " min error)");
  assert.ok(
    result.bootstrapUpperBound95 === null || result.bootstrapUpperBound95 > 0.05,
    "a scrambled time series must not pass the conservative family-wise 95% upper-bound threshold"
  );
  assert.equal(result.candidate, false,
    "candidate promotion must remain withheld when the bootstrap is unavailable or inconclusive");
});

test("block bootstrap preserves deterministic multi-scale null diagnostics", () => {
  const period = 3.4, epoch = 1.7, depth = 0.025, duration = 0.14;
  const points = [];
  let seed = 17;
  let correlated = 0;
  for (let i = 0; i <= 900; i += 1) {
    const time = i * 0.02;
    const phase = ((time - epoch) / period + 0.5) % 1;
    const transit = Math.abs((((phase + 0.5) % 1) + 1) % 1 - 0.5) < duration / period / 2;
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const white = (seed / 4294967295 - 0.5) * 0.0005;
    correlated = 0.82 * correlated + white;
    points.push({ time, flux: 1 - (transit ? depth : 0) + correlated, error: 0.0003 });
  }
  const options = {
    minPeriodDays: 2.5,
    maxPeriodDays: 4.2,
    bootstrapTrialsPerBlock: 8,
    bootstrapSeed: 77
  };
  const first = analyzeLightCurve(points, options);
  const second = analyzeLightCurve(points, options);
  assert.equal(first.bootstrapMethod?.includes("Moving-block residual bootstrap"), true);
  assert.deepEqual(first.bootstrapBlockLengths, [6, 24, 210]);
  assert.equal(first.bootstrapTotalSurrogates, 24);
  assert.ok(first.bootstrapExceedanceRate >= 1 / 9 && first.bootstrapExceedanceRate <= 1);
  assert.equal(first.bootstrapSurrogatesPerBlock, 8);
  assert.equal(first.candidate, false, "eight surrogates per scale cannot resolve a 5% screening threshold and must not promote a candidate");
  assert.equal(first.bootstrapResolution, 1 / 9);
  assert.equal(first.bootstrapIsResolved, false);
  assert.ok(first.bootstrapUpperBound95 > 0.05);
  assert.ok(first.bootstrapBlockResults.every((item) => Number.isFinite(item.familyWiseUpperBound95)));
  assert.ok(first.bootstrapBlockResults.every((item) => item.surrogates === 8),
    "each tested block length must record its actual surrogate count");
  assert.equal(first.bootstrapExceedanceRate, second.bootstrapExceedanceRate);
  assert.deepEqual(first.bootstrapBlockResults, second.bootstrapBlockResults);
});


test("real Kepler noise injection matrix measures recovery across period, depth and duration", (t) => {
  const kepler10Bytes = readFileSync(new URL("./fixtures/kepler-10-q6.fits", import.meta.url));
  const kepler10Hash = "24221fb7c7c43353de09eb3d0aabe1f58c80d8f8e64da5f7733b8e7a4bf94f3f";
  assert.equal(createHash("sha256").update(kepler10Bytes).digest("hex"), kepler10Hash);
  const kepler10 = parseFitsLightCurve(toArrayBuffer(kepler10Bytes), { excludeFlagged: false });
  const kepler8 = loadKepler8();

  const targets = [
    {
      name: "Kepler-10 Q6",
      points: prepareLightCurve(kepler10.points, { excludeFlagged: true }).points
    },
    {
      name: "Kepler-8 Q1",
      points: prepareLightCurve(kepler8.points, { excludeFlagged: true }).points
    }
  ];
  const periodCases = [
    { period: 2.1, minPeriodDays: 1.85, maxPeriodDays: 2.35 },
    { period: 4.5, minPeriodDays: 4.2, maxPeriodDays: 4.8 }
  ];
  const depthsPpm = [1000, 2500];
  const durationsHours = [1.5, 3];
  const outcomes = [];

  for (const target of targets) {
    for (const periodCase of periodCases) {
      for (const depthPpm of depthsPpm) {
        for (const durationHours of durationsHours) {
          const cadence = target.points[1].time - target.points[0].time;
          const epoch = target.points[0].time + cadence * 10;
          const injected = injectBox(target.points, {
            period: periodCase.period,
            epoch,
            durationHours,
            primaryDepth: depthPpm / 1e6
          });
          const result = analyzeLightCurve(injected, {
            minPeriodDays: periodCase.minPeriodDays,
            maxPeriodDays: periodCase.maxPeriodDays,
            maxPeriodTrials: 1800,
            bins: 256,
            oversample: 5,
            excludeFlagged: true,
            bootstrapTrialsPerBlock: 0
          });
          const periodErrorMinutes = result.periodDays
            ? Math.abs(result.periodDays - periodCase.period) * 24 * 60
            : Infinity;
          outcomes.push({
            target: target.name,
            injectedPeriodDays: periodCase.period,
            injectedDepthPpm: depthPpm,
            injectedDurationHours: durationHours,
            recoveredPeriodDays: result.periodDays,
            periodErrorMinutes,
            events: result.eventCount,
            recovered: Number.isFinite(periodErrorMinutes) && periodErrorMinutes <= 5 && result.eventCount >= 2
          });
        }
      }
    }
  }

  const successes = outcomes.filter((item) => item.recovered).length;
  const total = outcomes.length;
  const proportion = successes / total;
  const z = 1.96;
  const zSquared = z * z;
  const denominator = 1 + zSquared / total;
  const center = (proportion + zSquared / (2 * total)) / denominator;
  const margin = z * Math.sqrt(proportion * (1 - proportion) / total + zSquared / (4 * total * total)) / denominator;
  const interval = [Math.max(0, center - margin), Math.min(1, center + margin)];
  const byTarget = Object.fromEntries(targets.map((target) => [
    target.name,
    outcomes.filter((item) => item.target === target.name && item.recovered).length
  ]));

  t.diagnostic("Real-noise injection matrix: " + JSON.stringify({
    successes,
    total,
    recoveryFraction: Number(proportion.toFixed(3)),
    wilson95: interval.map((value) => Number(value.toFixed(3))),
    recoveredByTarget: byTarget,
    outcomes
  }));

  assert.equal(total, 16);
  assert.ok(successes >= 14,
    "the alias-aware ranking must retain the measured 14/16 recovery floor on the deterministic real-noise matrix; observed: " + JSON.stringify(outcomes));
  assert.equal(byTarget["Kepler-10 Q6"], 8,
    "all eight Kepler-10 Q6 combinations must remain recoverable: " + JSON.stringify(outcomes.filter((item) => item.target === "Kepler-10 Q6")));
  assert.ok(byTarget["Kepler-8 Q1"] >= 6,
    "at least six Kepler-8 Q1 controls must remain recoverable after alias-aware ranking: " + JSON.stringify(outcomes.filter((item) => item.target === "Kepler-8 Q1")));
});



test("blind full-range BLS ranking suppresses high-SNR aliases with poor event coverage", (t) => {
  const parsed = loadKepler8();
  const publishedPlanet = analyzeLightCurve(parsed.points, {
    minPeriodDays: 3.3,
    maxPeriodDays: 3.75,
    excludeFlagged: true,
    bootstrapTrialsPerBlock: 0
  });
  assert.ok(publishedPlanet.periodDays);
  assert.ok(Math.abs(publishedPlanet.periodDays - KEPLER8_PERIOD_DAYS) * 24 * 60 < 5);
  const durationDays = publishedPlanet.durationHours / 24;
  const clean = publishedPlanet.points.filter((point) => {
    const cycle = (point.time - publishedPlanet.epoch) / publishedPlanet.periodDays;
    const phase = ((cycle + 0.5) % 1 + 1) % 1 - 0.5;
    // Exclude a padded window around each known Kepler-8 b transit so the
    // blind injected planet—not the already-known planet—is what the full-range
    // 1–10 day search must discover.
    return Math.abs(phase) > durationDays * 1.5 / publishedPlanet.periodDays / 2;
  });
  const cases = [
    { period: 2.1, depthPpm: 1000, durationHours: 1.5 },
    { period: 2.1, depthPpm: 1000, durationHours: 3 },
    { period: 2.1, depthPpm: 2500, durationHours: 1.5 },
    { period: 4.5, depthPpm: 1000, durationHours: 1.5 },
    { period: 4.5, depthPpm: 1000, durationHours: 3 },
    { period: 4.5, depthPpm: 2500, durationHours: 1.5 },
    { period: 4.5, depthPpm: 2500, durationHours: 3 }
  ];
  const outcomes = [];
  for (const item of cases) {
    const epoch = clean[0].time + (clean[1].time - clean[0].time) * 10;
    const injected = injectBox(clean, {
      period: item.period,
      epoch,
      durationHours: item.durationHours,
      primaryDepth: item.depthPpm / 1e6
    });
    const result = analyzeLightCurve(injected, {
      minPeriodDays: 1,
      maxPeriodDays: 10,
      maxPeriodTrials: 6000,
      maxRefinementPeaks: 12,
      refinementSteps: 40,
      bins: 256,
      oversample: 5,
      excludeFlagged: true,
      bootstrapTrialsPerBlock: 0
    });
    const periodErrorMinutes = result.periodDays
      ? Math.abs(result.periodDays - item.period) * 24 * 60
      : Infinity;
    outcomes.push({
      injectedPeriodDays: item.period,
      depthPpm: item.depthPpm,
      durationHours: item.durationHours,
      recoveredPeriodDays: result.periodDays,
      periodErrorMinutes: Number.isFinite(periodErrorMinutes) ? Number(periodErrorMinutes.toFixed(2)) : null,
      events: result.eventCount,
      opportunities: result.periodObservedOpportunities,
      eventCoverage: result.periodEventCoverage,
      rankingScore: result.periodRankingScore,
      rawBlsScore: result.bestPeriodScore,
      gridLimited: result.periodGridLimited
    });
  }
  const recovered = outcomes.filter((item) =>
    Number.isFinite(item.periodErrorMinutes) &&
    item.periodErrorMinutes <= 5 &&
    item.events >= 2
  ).length;
  t.diagnostic("Blind Kepler-8 full-range alias-aware injection matrix: " + JSON.stringify({
    total: outcomes.length,
    recoveries: recovered,
    outcomes
  }));
  assert.equal(outcomes.length, cases.length);
  assert.ok(outcomes.every((item) =>
    Number.isFinite(item.rawBlsScore) &&
    Number.isFinite(item.rankingScore) &&
    Number.isFinite(item.eventCoverage) &&
    item.eventCoverage >= 0.8
  ), "the blind search must recover peaks supported by consistent detections across observable transit windows");
  assert.ok(recovered >= 6,
    "the blind full-range search should recover at least six of these seven injections without using injected periods: " +
    JSON.stringify(outcomes));
});

test("measures whether gap-aware detrending improves Kepler-8 real-noise injection recovery", (t) => {
  const parsed = loadKepler8();
  const clean = prepareLightCurve(parsed.points, { excludeFlagged: true }).points;
  const periodCases = [
    { period: 2.1, minPeriodDays: 1.85, maxPeriodDays: 2.35 },
    { period: 4.5, minPeriodDays: 4.2, maxPeriodDays: 4.8 }
  ];
  const depthsPpm = [1000, 2500];
  const durationsHours = [1.5, 3];
  const windowsDays = [2, 5];
  const summary = [];

  for (const periodCase of periodCases) {
    for (const depthPpm of depthsPpm) {
      for (const durationHours of durationsHours) {
        const epoch = clean[0].time + (clean[1].time - clean[0].time) * 10;
        const injected = injectBox(clean, {
          period: periodCase.period,
          epoch,
          durationHours,
          primaryDepth: depthPpm / 1e6
        });
        for (const windowDays of windowsDays) {
          const result = analyzeLightCurve(injected, {
            minPeriodDays: periodCase.minPeriodDays,
            maxPeriodDays: periodCase.maxPeriodDays,
            maxPeriodTrials: 1800,
            bins: 256,
            oversample: 5,
            excludeFlagged: true,
            detrendWindowDays: windowDays,
            bootstrapTrialsPerBlock: 0
          });
          assert.equal(result.detrending?.windowDays, windowDays,
            "the requested gap-aware detrending window must be applied");
          const errorMinutes = result.periodDays
            ? Math.abs(result.periodDays - periodCase.period) * 24 * 60
            : Infinity;
          summary.push({
            periodDays: periodCase.period,
            depthPpm,
            durationHours,
            detrendWindowDays: windowDays,
            recoveredPeriodDays: result.periodDays,
            periodErrorMinutes: Number.isFinite(errorMinutes) ? Number(errorMinutes.toFixed(2)) : null,
            events: result.eventCount,
            recovered: errorMinutes <= 5 && result.eventCount >= 2
          });
        }
      }
    }
  }

  const byWindow = Object.fromEntries(windowsDays.map((window) => [
    window,
    summary.filter((item) => item.detrendWindowDays === window && item.recovered).length
  ]));
  t.diagnostic("Kepler-8 detrending sensitivity matrix: " + JSON.stringify({
    totalPerWindow: 8,
    recoveredByWindow: byWindow,
    outcomes: summary
  }));
  assert.equal(summary.length, 16);
  assert.ok(summary.every((item) => Number.isFinite(item.events)));
  assert.ok(byWindow[2] >= 2, "2-day detrending must retain the measured recovery floor");
  assert.ok(byWindow[5] >= 2, "5-day detrending must retain the measured recovery floor");
});


test("compares broad and injected-period-local searches for Kepler-8 aliases", (t) => {
  const parsed = loadKepler8();
  const clean = prepareLightCurve(parsed.points, { excludeFlagged: true }).points;
  const periodCases = [
    { period: 2.1, broadMin: 1.85, broadMax: 2.35 },
    { period: 4.5, broadMin: 4.2, broadMax: 4.8 }
  ];
  const depthsPpm = [1000, 2500];
  const durationsHours = [1.5, 3];
  const outcomes = [];

  for (const periodCase of periodCases) {
    for (const depthPpm of depthsPpm) {
      for (const durationHours of durationsHours) {
        const epoch = clean[0].time + (clean[1].time - clean[0].time) * 10;
        const injected = injectBox(clean, {
          period: periodCase.period,
          epoch,
          durationHours,
          primaryDepth: depthPpm / 1e6
        });
        const common = {
          maxPeriodTrials: 1800,
          bins: 256,
          oversample: 5,
          excludeFlagged: true,
          bootstrapTrialsPerBlock: 0
        };
        const broad = analyzeLightCurve(injected, {
          ...common,
          minPeriodDays: periodCase.broadMin,
          maxPeriodDays: periodCase.broadMax
        });
        const broadMorePeaks = analyzeLightCurve(injected, {
          ...common,
          minPeriodDays: periodCase.broadMin,
          maxPeriodDays: periodCase.broadMax,
          maxRefinementPeaks: 24
        });
        const local = analyzeLightCurve(injected, {
          ...common,
          minPeriodDays: periodCase.period - 0.05,
          maxPeriodDays: periodCase.period + 0.05
        });
        const broadErrorMinutes = broad.periodDays
          ? Math.abs(broad.periodDays - periodCase.period) * 24 * 60
          : null;
        const broadMorePeaksErrorMinutes = broadMorePeaks.periodDays
          ? Math.abs(broadMorePeaks.periodDays - periodCase.period) * 24 * 60
          : null;
        const localErrorMinutes = local.periodDays
          ? Math.abs(local.periodDays - periodCase.period) * 24 * 60
          : null;
        outcomes.push({
          injectedPeriodDays: periodCase.period,
          depthPpm,
          durationHours,
          broad: {
            recoveredPeriodDays: broad.periodDays,
            errorMinutes: broadErrorMinutes,
            score: broad.bestPeriodScore,
            events: broad.eventCount,
            gridLimited: broad.periodGridLimited,
            refinedPeaks: broad.refinedPeakCount
          },
          broadMorePeaks: {
            recoveredPeriodDays: broadMorePeaks.periodDays,
            errorMinutes: broadMorePeaksErrorMinutes,
            score: broadMorePeaks.bestPeriodScore,
            events: broadMorePeaks.eventCount,
            gridLimited: broadMorePeaks.periodGridLimited,
            refinedPeaks: broadMorePeaks.refinedPeakCount,
            refinedCandidates: broadMorePeaks.periodSearchCandidates
          },
          local: {
            recoveredPeriodDays: local.periodDays,
            errorMinutes: localErrorMinutes,
            score: local.bestPeriodScore,
            events: local.eventCount,
            gridLimited: local.periodGridLimited
          }
        });
      }
    }
  }

  const broadRecoveries = outcomes.filter((item) =>
    Number.isFinite(item.broad.errorMinutes) && item.broad.errorMinutes <= 5 && item.broad.events >= 2
  ).length;
  const broadMorePeaksRecoveries = outcomes.filter((item) =>
    Number.isFinite(item.broadMorePeaks.errorMinutes) &&
    item.broadMorePeaks.errorMinutes <= 5 && item.broadMorePeaks.events >= 2
  ).length;
  const localRecoveries = outcomes.filter((item) =>
    Number.isFinite(item.local.errorMinutes) && item.local.errorMinutes <= 5 && item.local.events >= 2
  ).length;
  t.diagnostic("Kepler-8 broad-vs-local period search: " + JSON.stringify({
    total: outcomes.length,
    broadRecoveries,
    broadMorePeaksRecoveries,
    localRecoveries,
    outcomes
  }));

  assert.equal(outcomes.length, 8);
  assert.ok(outcomes.every((item) =>
    Number.isFinite(item.broad.score) &&
    Number.isFinite(item.broadMorePeaks.score) &&
    Number.isFinite(item.local.score)
  ), "all three search configurations must return finite BLS scores");
});
