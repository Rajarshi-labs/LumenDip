import test from "node:test";
import assert from "node:assert/strict";
import { fitTransitModel } from "../js/transit-fit.js";
import { transitLightCurve } from "../js/transit-model.js";
import { median } from "../js/statistics.js";
import { analyzeLightCurve } from "../js/analysis.js";

function seededNoise(count, amplitude = 0.00025, seed = 321) {
  let state = seed >>> 0;
  const values = [];
  for (let index = 0; index < count; index += 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    values.push((state / 4294967295 - 0.5) * 2 * amplitude);
  }
  return values;
}

function makeInjectedFitFixture() {
  const truth = {
    periodDays: 2.75,
    epoch: 1.375,
    radiusRatio: 0.08,
    impactParameter: 0.35,
    scaledSemiMajorAxis: 9,
    limbDarkeningU1: 0.3,
    limbDarkeningU2: 0.2
  };
  const cadenceDays = 0.01;
  const exposureDurationDays = 0.02;
  const times = Array.from({ length: 2200 }, (_, index) => index * cadenceDays);
  const model = transitLightCurve(times, truth, {
    exposureDurationDays,
    exposureSubsamples: 7
  });
  const noise = seededNoise(times.length);
  const points = times.map((time, index) => ({
    time,
    flux: model[index] + noise[index],
    error: 0.00025,
    quality: 0
  }));
  const durationHours = 24 * truth.periodDays / Math.PI *
    Math.asin(Math.sqrt((1 + truth.radiusRatio) ** 2 - truth.impactParameter ** 2) /
      (truth.scaledSemiMajorAxis * Math.sqrt(1 - (truth.impactParameter / truth.scaledSemiMajorAxis) ** 2)));
  return {
    truth,
    points,
    durationHours,
    analysis: {
      periodDays: truth.periodDays,
      epoch: truth.epoch + 0.006,
      durationHours: durationHours * 1.12,
      depthFraction: 0.008,
      baselineFlux: 1,
      noisePpm: 250
    }
  };
}

test("transit fitter recovers injected radius, impact and epoch on synthetic limb-darkened data", () => {
  const fixture = makeInjectedFitFixture();
  const result = fitTransitModel(fixture.points, fixture.analysis, {
    exposureDurationDays: 0.02,
    exposureSubsamples: 7,
    limbDarkeningU1: fixture.truth.limbDarkeningU1,
    limbDarkeningU2: fixture.truth.limbDarkeningU2,
    maxIterations: 850
  });
  assert.equal(result.periodHeldFixed, true);
  assert.equal(result.periodDays, fixture.truth.periodDays);
  assert.equal(result.converged, true, "the well-sampled synthetic fit must reach the optimizer convergence tolerance");
  assert.equal(result.optimizerStatus, "converged");
  assert.equal(result.sampleCount > 40, true);
  assert.ok(Math.abs(result.fittedParameters.epoch - fixture.truth.epoch) < 0.006,
    `epoch recovery error ${result.fittedParameters.epoch - fixture.truth.epoch}`);
  assert.ok(Math.abs(result.fittedParameters.radiusRatio - fixture.truth.radiusRatio) < 0.012,
    `radius ratio recovery ${result.fittedParameters.radiusRatio}`);
  assert.ok(Math.abs(result.fittedParameters.impactParameter - fixture.truth.impactParameter) < 0.25,
    `impact parameter recovery ${result.fittedParameters.impactParameter}`);
  assert.ok(Math.abs(result.fittedParameters.scaledSemiMajorAxis - fixture.truth.scaledSemiMajorAxis) < 2.5,
    `scaled semi-major axis recovery ${result.fittedParameters.scaledSemiMajorAxis}`);
  assert.ok(result.objectiveWeightedMeanSquare < result.noTransitWeightedMeanSquare * 0.25);
  assert.ok(result.residualRms < 0.001);
  assert.ok(result.conditionalUncertainties,
    "the well-sampled synthetic fit should have an invertible local weighted Jacobian");
  assert.ok(Object.values(result.conditionalUncertainties).every((value) =>
    Number.isFinite(value) && value > 0
  ));
  assert.match(result.uncertaintyStatus, /Conditional local-linear errors available/);
  assert.match(result.uncertaintyDiagnostics.scope, /fixed BLS period/);
});

test("transit fitter rejects incomplete transit windows", () => {
  const fixture = makeInjectedFitFixture();
  assert.throws(
    () => fitTransitModel(fixture.points.slice(0, 15), fixture.analysis),
    /At least 20 observations/
  );
});

test("transit fitter validates analysis metadata and physical duration before optimization", () => {
  const fixture = makeInjectedFitFixture();

  assert.throws(
    () => fitTransitModel(fixture.points, { ...fixture.analysis, baselineFlux: Infinity }),
    /finite positive analysis reference flux/
  );
  assert.throws(
    () => fitTransitModel(fixture.points, { ...fixture.analysis, noisePpm: NaN }),
    /finite positive robust noise estimate/
  );
  assert.throws(
    () => fitTransitModel(fixture.points, { ...fixture.analysis, depthFraction: 1.1 }),
    /depth must be greater than zero and less than one/
  );
  assert.throws(
    () => fitTransitModel(fixture.points, fixture.analysis, { durationHours: fixture.truth.periodDays * 12 }),
    /shorter than half the orbital period/
  );
});

test("transit fitter rejects invalid model settings before entering the optimizer", () => {
  const fixture = makeInjectedFitFixture();

  assert.throws(
    () => fitTransitModel(fixture.points, fixture.analysis, {
      limbDarkeningU1: 1.2,
      limbDarkeningU2: 0.1
    }),
    /limb-darkening coefficients/
  );
  assert.throws(
    () => fitTransitModel(fixture.points, fixture.analysis, { exposureDurationDays: Infinity }),
    /Exposure duration must be finite and non-negative/
  );
});

test("transit fitter ignores null rows and falls back from non-finite pre-normalized values", () => {
  const fixture = makeInjectedFitFixture();
  const points = [null, ...fixture.points.map((point, index) => ({
    ...point,
    normalized: index % 31 === 0 ? Infinity : undefined
  }))];
  const result = fitTransitModel(points, fixture.analysis, {
    exposureDurationDays: 0.02,
    exposureSubsamples: 7,
    limbDarkeningU1: fixture.truth.limbDarkeningU1,
    limbDarkeningU2: fixture.truth.limbDarkeningU2,
    maxIterations: 850
  });
  assert.equal(result.converged, true);
  assert.equal(result.sampleCount > 40, true);
  assert.ok(result.points.every((point) => Number.isFinite(point.observedFlux) &&
    Number.isFinite(point.modelFlux) && Number.isFinite(point.residual)));
});

test("transit fitter rejects uncertainty scales that underflow every statistical weight", () => {
  const fixture = makeInjectedFitFixture();
  const points = fixture.points.map((point) => ({ ...point, error: 1e200 }));
  assert.throws(
    () => fitTransitModel(points, { ...fixture.analysis, noisePpm: 1e200 }),
    /cannot form finite positive weights/
  );
});

test("transit fitter preserves nonzero flux errors and returns finite model residuals", () => {
  const fixture = makeInjectedFitFixture();
  const result = fitTransitModel(fixture.points, fixture.analysis, {
    exposureDurationDays: 0.02,
    limbDarkeningU1: 0.3,
    limbDarkeningU2: 0.2,
    maxIterations: 750
  });
  assert.ok(result.points.length > 20);
  assert.ok(result.points.every((point) =>
    Number.isFinite(point.observedFlux) &&
    Number.isFinite(point.modelFlux) &&
    Number.isFinite(point.residual)
  ));
});

test("analysis exposes the physical fit only when explicitly requested and never changes BLS screening", () => {
  const fixture = makeInjectedFitFixture();
  const result = analyzeLightCurve(fixture.points, {
    minPeriodDays: 2.65,
    maxPeriodDays: 2.85,
    maxPeriodTrials: 2400,
    fitTransitModel: true,
    exposureDurationDays: 0.02,
    exposureSubsamples: 7,
    bootstrapTrialsPerBlock: 0,
    limbDarkeningU1: fixture.truth.limbDarkeningU1,
    limbDarkeningU2: fixture.truth.limbDarkeningU2
  });
  assert.ok(result.periodDays);
  assert.ok(result.physicalFit);
  assert.equal(result.physicalFit.periodHeldFixed, true);
  assert.equal(result.physicalFit.periodDays, result.periodDays);
  assert.equal(result.physicalFitError, null);
  assert.equal(result.candidate, false,
    "the model fit does not bypass the independent block-bootstrap candidate safeguard");
  const withoutFit = analyzeLightCurve(fixture.points, {
    minPeriodDays: 2.65,
    maxPeriodDays: 2.85,
    maxPeriodTrials: 2400,
    bootstrapTrialsPerBlock: 0
  });
  assert.equal(withoutFit.physicalFit, null);
});
