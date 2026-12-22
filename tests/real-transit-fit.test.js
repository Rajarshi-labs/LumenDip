import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { parseFitsLightCurve } from "../js/fits.js";
import { analyzeLightCurve } from "../js/analysis.js";
import { fitTransitModel } from "../js/transit-fit.js";

const FIXTURE = new URL("./fixtures/kepler-10-q6.fits", import.meta.url);
const EXPECTED_SHA256 = "24221fb7c7c43353de09eb3d0aabe1f58c80d8f8e64da5f7733b8e7a4bf94f3f";
const KEPLER8_FIXTURE = new URL("./fixtures/kepler-8-q1.fits", import.meta.url);
const KEPLER8_SHA256 = "5bc32df02be34ddacb6d95d5e2d0689623bae753f0d989639deeb4c1e5db61ed";

function toArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

test("physical limb-darkened transit fit improves the real Kepler-10 Q6 residuals", (t) => {
  const bytes = readFileSync(FIXTURE);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), EXPECTED_SHA256);
  const parsed = parseFitsLightCurve(toArrayBuffer(bytes), { excludeFlagged: false });
  const analysis = analyzeLightCurve(parsed.points, {
    minPeriodDays: 0.75,
    maxPeriodDays: 0.95,
    excludeFlagged: true,
    maxPeriodTrials: 3500,
    oversample: 5,
    bootstrapTrialsPerBlock: 0
  });
  const fit = fitTransitModel(analysis.points, analysis, {
    exposureDurationDays: analysis.cadenceDays,
    exposureSubsamples: 3,
    maxFitPoints: 600,
    maxIterations: 650,
    limbDarkeningU1: 0.35,
    limbDarkeningU2: 0.2
  });

  assert.equal(fit.periodHeldFixed, true);
  assert.equal(fit.periodDays, analysis.periodDays);
  assert.equal(fit.converged, true, "Kepler-10 physical optimizer must converge");
  assert.equal(fit.conditionalUncertainties, null,
    "weak ingress/egress geometry must not be reported with misleading local covariance errors");
  assert.ok(fit.sampleCount >= 100);
  assert.ok(fit.fittedParameters.radiusRatio > 0.001 && fit.fittedParameters.radiusRatio < 0.1);
  assert.ok(fit.fittedParameters.impactParameter >= 0 && fit.fittedParameters.impactParameter < 1 + fit.fittedParameters.radiusRatio);
  assert.ok(fit.fittedParameters.scaledSemiMajorAxis > 1 + fit.fittedParameters.radiusRatio);
  assert.ok(Number.isFinite(fit.residualRms) && fit.residualRms > 0);
  assert.ok(fit.objectiveWeightedMeanSquare < fit.noTransitWeightedMeanSquare * 0.8,
    "the physical model should improve the real transit-window fit over a flat no-transit baseline");
  assert.match(fit.uncertaintyStatus, /Conditional/);
  assert.equal(typeof fit.converged, "boolean");
  assert.ok(["converged", "maximum-iterations-or-simplex-stall"].includes(fit.optimizerStatus));
  t.diagnostic("Kepler-10 b physical fit: " + JSON.stringify({
    periodDaysHeldFixed: fit.periodDays,
    radiusRatio: Number(fit.fittedParameters.radiusRatio.toFixed(6)),
    impactParameter: Number(fit.fittedParameters.impactParameter.toFixed(4)),
    scaledSemiMajorAxis: Number(fit.fittedParameters.scaledSemiMajorAxis.toFixed(4)),
    epoch: Number(fit.fittedParameters.epoch.toFixed(6)),
    converged: fit.converged,
    iterations: fit.iterations,
    residualRmsPpm: Number((fit.residualRms * 1e6).toFixed(2)),
    weightedMse: fit.objectiveWeightedMeanSquare.toExponential(4),
    flatBaselineMse: fit.noTransitWeightedMeanSquare.toExponential(4),
    conditionalUncertainties: fit.conditionalUncertainties
  }));
  if (fit.conditionalUncertainties) {
    assert.ok(Object.values(fit.conditionalUncertainties).every((value) =>
      Number.isFinite(value) && value > 0
    ));
    assert.match(fit.uncertaintyDiagnostics.scope, /fixed BLS period/);
  }
});

test("physical limb-darkened transit fit improves the real Kepler-8 Q1 residuals", (t) => {
  const bytes = readFileSync(KEPLER8_FIXTURE);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), KEPLER8_SHA256);
  const parsed = parseFitsLightCurve(toArrayBuffer(bytes), { excludeFlagged: false });
  const analysis = analyzeLightCurve(parsed.points, {
    minPeriodDays: 3.3,
    maxPeriodDays: 3.75,
    excludeFlagged: true,
    maxPeriodTrials: 3500,
    oversample: 5,
    bootstrapTrialsPerBlock: 0
  });
  const fit = fitTransitModel(analysis.points, analysis, {
    exposureDurationDays: analysis.cadenceDays,
    exposureSubsamples: 3,
    maxFitPoints: 500,
    maxIterations: 650,
    limbDarkeningU1: 0.35,
    limbDarkeningU2: 0.2
  });

  assert.equal(fit.periodHeldFixed, true);
  assert.equal(fit.periodDays, analysis.periodDays);
  assert.equal(fit.converged, true, "Kepler-8 physical optimizer must converge");
  assert.ok(fit.conditionalUncertainties,
    "the better-sampled deep transit should yield an identifiable local covariance");
  assert.ok(Object.values(fit.conditionalUncertainties).every((value) =>
    Number.isFinite(value) && value > 0
  ));
  assert.ok(fit.sampleCount >= 50);
  assert.ok(fit.fittedParameters.radiusRatio > 0.01 && fit.fittedParameters.radiusRatio < 0.3);
  assert.ok(fit.fittedParameters.impactParameter >= 0 &&
    fit.fittedParameters.impactParameter < 1 + fit.fittedParameters.radiusRatio);
  assert.ok(fit.fittedParameters.scaledSemiMajorAxis > 1 + fit.fittedParameters.radiusRatio);
  assert.ok(fit.objectiveWeightedMeanSquare < fit.noTransitWeightedMeanSquare * 0.5,
    "the physical model should explain the deep Kepler-8 transit better than a flat baseline");
  assert.ok(fit.residualRms < 0.002);
  assert.match(fit.uncertaintyStatus, /Conditional/);
  t.diagnostic("Kepler-8 b physical fit: " + JSON.stringify({
    periodDaysHeldFixed: fit.periodDays,
    radiusRatio: Number(fit.fittedParameters.radiusRatio.toFixed(6)),
    impactParameter: Number(fit.fittedParameters.impactParameter.toFixed(4)),
    scaledSemiMajorAxis: Number(fit.fittedParameters.scaledSemiMajorAxis.toFixed(4)),
    epoch: Number(fit.fittedParameters.epoch.toFixed(6)),
    converged: fit.converged,
    iterations: fit.iterations,
    residualRmsPpm: Number((fit.residualRms * 1e6).toFixed(2)),
    weightedMse: Number(fit.objectiveWeightedMeanSquare.toFixed(6)),
    flatBaselineMse: Number(fit.noTransitWeightedMeanSquare.toFixed(6)),
    conditionalUncertainties: fit.conditionalUncertainties
  }));
});
