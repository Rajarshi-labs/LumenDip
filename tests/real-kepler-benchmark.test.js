import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { parseFitsLightCurve } from "../js/fits.js";
import { analyzeLightCurve } from "../js/analysis.js";

const FIXTURE = new URL("./fixtures/kepler-10-q6.fits", import.meta.url);
const EXPECTED_SHA256 = "24221fb7c7c43353de09eb3d0aabe1f58c80d8f8e64da5f7733b8e7a4bf94f3f";
const REFERENCE_PERIOD_DAYS = 0.83749070;

function toArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

test("real Kepler-10 Q6 FITS: verifies provenance, QUALITY filtering and recovered period", (t) => {
  const bytes = readFileSync(FIXTURE);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  assert.equal(sha256, EXPECTED_SHA256, "the test fixture must remain the documented MAST product");

  const parsed = parseFitsLightCurve(toArrayBuffer(bytes), {
    excludeFlagged: false,
    fileName: "kplr011904151-2010265121752_llc.fits"
  });

  assert.equal(parsed.metadata.mission, "Kepler");
  assert.equal(parsed.metadata.fluxColumn, "PDCSAP_FLUX");
  assert.equal(parsed.metadata.qualityColumnPresent, true,
    "Kepler light curves use SAP_QUALITY, not only a generic QUALITY column");
  assert.equal(parsed.points.length, 4272, "invalid time/flux rows must be rejected before applying the quality mask");
  assert.equal(parsed.metadata.rejectedInvalidCount, 126);

  const result = analyzeLightCurve(parsed.points, {
    minPeriodDays: 0.75,
    maxPeriodDays: 0.95,
    stellarRadiusSolar: 1.056,
    excludeFlagged: true,
    oversample: 5,
    maxPeriodTrials: 3500,
    bootstrapTrialsPerBlock: 0
  });

  assert.equal(result.pointCount, 3805, "only SAP_QUALITY = 0 observations should be used");
  assert.equal(result.rejectedQualityCount, 467);
  assert.ok(result.periodDays, "the real light curve should recover a repeated transit period");
  const periodErrorMinutes = Math.abs(result.periodDays - REFERENCE_PERIOD_DAYS) * 24 * 60;
  assert.ok(periodErrorMinutes < 5,
    `recovered period should be within five minutes of the NASA reference; got ${result.periodDays} d (${periodErrorMinutes.toFixed(2)} min error)`);
  assert.ok(result.eventCount >= 60,
    "the long Q6 baseline should recover a substantial fraction of Kepler-10 b's observed transit events");
  assert.ok(result.snr > 20 && result.snr < 200,
    "the uncertainty-weighted BLS statistic should remain finite and physically meaningful for the real FITS errors");
  assert.ok(result.depthUncertainty < result.depthFraction,
    "the measured transit-depth uncertainty must be smaller than the recovered depth in this benchmark");
  assert.ok(result.durationHours >= 0.5 && result.durationHours <= 4,
    "the recovered event duration should be physically plausible for the benchmark target");

  t.diagnostic("Kepler-10 b / KIC 11904151, Q6 long cadence: " + JSON.stringify({
    rawRows: 4398,
    invalidRows: 126,
    qualityZeroSamples: result.pointCount,
    rejectedQualitySamples: result.rejectedQualityCount,
    recoveredPeriodDays: Number(result.periodDays.toFixed(7)),
    referencePeriodDays: REFERENCE_PERIOD_DAYS,
    periodErrorMinutes: Number(periodErrorMinutes.toFixed(2)),
    durationHours: Number(result.durationHours.toFixed(2)),
    eventCount: result.eventCount,
    depthPpm: Number(result.depthPpm.toFixed(2)),
    noisePpm: Number(result.noisePpm.toFixed(2)),
    depthUncertaintyPpm: Number((result.depthUncertainty * 1e6).toFixed(2)),
    signalToNoise: Number(result.snr.toPrecision(5)),
    blsScore: Number(result.bestPeriodScore.toPrecision(5)),
    frequencyStepPerDay: Number(result.frequencyStep.toPrecision(5)),
    periodTrials: result.periodTrialCount,
    gridLimited: result.periodGridLimited
  }));
});
