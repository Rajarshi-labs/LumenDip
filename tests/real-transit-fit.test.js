import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { parseFitsLightCurve } from "../js/fits.js";
import { analyzeLightCurve } from "../js/analysis.js";
import { fitTransitModel } from "../js/transit-fit.js";

const FIXTURE = new URL("./fixtures/kepler-10-q6.fits", import.meta.url);
const EXPECTED_SHA256 = "24221fb7c7c43353de09eb3d0aabe1f58c80d8f8e64da5f7733b8e7a4bf94f3f";

function toArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

test("physical limb-darkened transit fit improves the real Kepler-10 Q6 residuals", () => {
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
  assert.ok(fit.sampleCount >= 100);
  assert.ok(fit.fittedParameters.radiusRatio > 0.001 && fit.fittedParameters.radiusRatio < 0.1);
  assert.ok(fit.fittedParameters.impactParameter >= 0 && fit.fittedParameters.impactParameter < 1 + fit.fittedParameters.radiusRatio);
  assert.ok(fit.fittedParameters.scaledSemiMajorAxis > 1 + fit.fittedParameters.radiusRatio);
  assert.ok(Number.isFinite(fit.residualRms) && fit.residualRms > 0);
  assert.ok(fit.objectiveWeightedMeanSquare < fit.noTransitWeightedMeanSquare * 0.8,
    "the physical model should improve the real transit-window fit over a flat no-transit baseline");
  assert.match(fit.uncertaintyStatus, /Conditional/);
  if (fit.conditionalUncertainties) {
    assert.ok(Object.values(fit.conditionalUncertainties).every((value) =>
      Number.isFinite(value) && value > 0
    ));
    assert.match(fit.uncertaintyDiagnostics.scope, /fixed BLS period/);
  }
});
