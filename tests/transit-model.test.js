import test from "node:test";
import assert from "node:assert/strict";
import {
  occultedFluxFraction,
  quadraticLimbDarkeningIntensity,
  transitFluxAtTime,
  transitLightCurve,
  validateTransitParameters
} from "../js/transit-model.js";

function circleOverlapFraction(z, p) {
  if (z >= 1 + p) return 0;
  if (z <= Math.abs(1 - p)) return Math.min(1, p * p);
  const first = p * p * Math.acos((z * z + p * p - 1) / (2 * z * p));
  const second = Math.acos((z * z + 1 - p * p) / (2 * z));
  const radicand = (-z + p + 1) * (z + p - 1) * (z - p + 1) * (z + p + 1);
  return (first + second - 0.5 * Math.sqrt(Math.max(0, radicand))) / Math.PI;
}

const uniformParameters = {
  periodDays: 3.4,
  epoch: 1.7,
  radiusRatio: 0.1,
  impactParameter: 0,
  scaledSemiMajorAxis: 10,
  limbDarkeningU1: 0,
  limbDarkeningU2: 0
};

test("uniform-disc central and fully interior transits match geometric area", () => {
  assert.ok(Math.abs(occultedFluxFraction(0, 0.1, 0, 0) - 0.01) < 1e-12);
  assert.ok(Math.abs(occultedFluxFraction(0.5, 0.1, 0, 0) - 0.01) < 1e-7);
});

test("partial limb overlap matches analytic two-circle geometry", () => {
  for (const [separation, radius] of [[0.98, 0.1], [1.02, 0.12], [0.91, 0.15], [0.999, 0.1]]) {
    const numerical = occultedFluxFraction(separation, radius, 0, 0);
    const analytic = circleOverlapFraction(separation, radius);
    assert.ok(Math.abs(numerical - analytic) < 2e-5,
      `numerical overlap at z=${separation}, p=${radius}: ${numerical}, expected ${analytic}`);
  }
});

test("no-overlap geometry returns exactly unit normalized stellar flux", () => {
  assert.equal(occultedFluxFraction(1.2, 0.1, 0, 0), 0);
  assert.equal(transitFluxAtTime(uniformParameters.epoch + uniformParameters.periodDays / 2, uniformParameters), 1);
});

test("quadratic limb darkening increases central intensity relative to the disk average", () => {
  const intensityCenter = quadraticLimbDarkeningIntensity(1, 0.4, 0.2);
  const intensityLimb = quadraticLimbDarkeningIntensity(0, 0.4, 0.2);
  const uniformDepth = occultedFluxFraction(0, 0.08, 0, 0);
  const darkenedDepth = occultedFluxFraction(0, 0.08, 0.4, 0.2);
  assert.equal(intensityCenter, 1);
  assert.ok(intensityLimb < intensityCenter);
  assert.ok(darkenedDepth > uniformDepth);
});

test("circular-orbit light curve produces a symmetric transit around the epoch", () => {
  const times = [
    uniformParameters.epoch - 0.05,
    uniformParameters.epoch,
    uniformParameters.epoch + 0.05
  ];
  const flux = transitLightCurve(times, uniformParameters);
  assert.ok(flux[1] < flux[0]);
  assert.ok(Math.abs(flux[0] - flux[2]) < 1e-12);
  assert.ok(Math.abs(flux[1] - 0.99) < 1e-7);
});

test("finite exposure integration softens a point-sampled ingress", () => {
  const contactOffset = uniformParameters.periodDays /
    (2 * Math.PI) * Math.asin((1 + uniformParameters.radiusRatio) / uniformParameters.scaledSemiMajorAxis);
  const time = uniformParameters.epoch - contactOffset - 0.005;
  const instantaneous = transitFluxAtTime(time, uniformParameters);
  const integrated = transitLightCurve([time], uniformParameters, {
    exposureDurationDays: 0.02,
    exposureSubsamples: 9
  })[0];
  assert.equal(instantaneous, 1,
    "the point sample just before first contact should remain out of transit");
  assert.ok(integrated < instantaneous,
    "an exposure spanning first contact must include some occulted stellar flux");
});

test("transit model rejects non-physical orbital and limb-darkening parameters", () => {
  assert.throws(() => validateTransitParameters({ ...uniformParameters, periodDays: 0 }), /period must be positive/);
  assert.throws(() => validateTransitParameters({ ...uniformParameters, radiusRatio: 1.1 }), /radius ratio/);
  assert.throws(() => validateTransitParameters({ ...uniformParameters, scaledSemiMajorAxis: 1 }), /semi-major axis/);
  assert.throws(() => validateTransitParameters({ ...uniformParameters, limbDarkeningU1: 1.2, limbDarkeningU2: 0.1 }), /limb-darkening/);
});
