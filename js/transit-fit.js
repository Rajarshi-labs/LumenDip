import { median } from "./statistics.js";
import { transitLightCurve, validateTransitParameters } from "./transit-model.js";

function clamp(value, lower, upper) {
  return Math.max(lower, Math.min(upper, value));
}

function wrapDistance(value) {
  return ((value + 0.5) % 1 + 1) % 1 - 0.5;
}

function selectTransitWindows(points, period, epoch, durationDays, maxPoints) {
  const halfWindowFraction = (durationDays * 2.5) / (2 * period);
  const selected = points.filter((point) =>
    Math.abs(wrapDistance((point.time - epoch) / period)) <= halfWindowFraction
  );
  if (selected.length <= maxPoints) return selected;
  const stride = selected.length / maxPoints;
  const result = [];
  for (let index = 0; index < maxPoints; index += 1) {
    result.push(selected[Math.min(selected.length - 1, Math.floor(index * stride))]);
  }
  return result;
}

function buildParameters(vector, periodDays, limbDarkening) {
  const [epoch, rawRadiusRatio, rawImpact, rawScaledA, baselineOffset] = vector;
  const radiusRatio = clamp(rawRadiusRatio, 0.001, 0.5);
  const impactParameter = clamp(rawImpact, 0, 1 + radiusRatio - 1e-4);
  const scaledSemiMajorAxis = clamp(rawScaledA, 1 + radiusRatio + 1e-3, 1000);
  return {
    periodDays,
    epoch,
    radiusRatio,
    impactParameter,
    scaledSemiMajorAxis,
    limbDarkeningU1: limbDarkening.u1,
    limbDarkeningU2: limbDarkening.u2,
    baselineOffset
  };
}

function evaluateFit(vector, data, fixed, options) {
  const parameters = buildParameters(vector, fixed.periodDays, fixed.limbDarkening);
  let theoretical;
  try {
    validateTransitParameters(parameters);
    theoretical = transitLightCurve(data.times, parameters, {
      exposureDurationDays: fixed.exposureDurationDays,
      exposureSubsamples: options.exposureSubsamples
    });
  } catch {
    return { score: Number.POSITIVE_INFINITY, parameters: null };
  }

  let weightedSquares = 0;
  let totalWeight = 0;
  for (let index = 0; index < theoretical.length; index += 1) {
    const model = theoretical[index] + parameters.baselineOffset;
    const residual = data.fluxes[index] - model;
    const weight = data.weights[index];
    weightedSquares += residual * residual * weight;
    totalWeight += weight;
  }
  if (!(totalWeight > 0) || !Number.isFinite(weightedSquares)) {
    return { score: Number.POSITIVE_INFINITY, parameters: null };
  }
  return {
    score: weightedSquares / totalWeight,
    parameters,
    modelFlux: theoretical.map((value) => value + parameters.baselineOffset)
  };
}

function vectorDistance(left, right, scales) {
  let sum = 0;
  for (let index = 0; index < left.length; index += 1) {
    const difference = (left[index] - right[index]) / scales[index];
    sum += difference * difference;
  }
  return Math.sqrt(sum);
}

function nelderMead(initial, steps, objective, options = {}) {
  const dimension = initial.length;
  const maximumIterations = Math.max(100, Math.min(2000, Math.floor(Number(options.maxIterations) || 500)));
  const scoreTolerance = Math.max(1e-12, Number(options.scoreTolerance) || 1e-9);
  const parameterTolerance = Math.max(1e-7, Number(options.parameterTolerance) || 1e-4);
  const simplex = [initial.slice()];
  for (let index = 0; index < dimension; index += 1) {
    const vertex = initial.slice();
    vertex[index] += steps[index];
    simplex.push(vertex);
  }
  const scales = steps.map((value) => Math.max(Math.abs(value), 1e-9));
  const evaluated = (vector) => ({ vector, score: objective(vector) });
  let vertices = simplex.map(evaluated);
  let iteration = 0;
  let converged = false;

  for (; iteration < maximumIterations; iteration += 1) {
    vertices.sort((a, b) => a.score - b.score);
    const best = vertices[0];
    const worst = vertices[dimension];
    const secondWorst = vertices[dimension - 1];
    const scoreSpread = Math.abs(worst.score - best.score);
    const parameterSpread = Math.max(...vertices.slice(1).map((vertex) =>
      vectorDistance(vertex.vector, best.vector, scales)
    ));
    if (scoreSpread <= scoreTolerance && parameterSpread <= parameterTolerance) {
      converged = true;
      break;
    }

    const centroid = Array(dimension).fill(0);
    for (let vertexIndex = 0; vertexIndex < dimension; vertexIndex += 1) {
      for (let coordinate = 0; coordinate < dimension; coordinate += 1) {
        centroid[coordinate] += vertices[vertexIndex].vector[coordinate] / dimension;
      }
    }

    const reflected = centroid.map((value, index) => value + (value - worst.vector[index]));
    const reflectedScore = objective(reflected);
    if (reflectedScore < best.score) {
      const expanded = centroid.map((value, index) => value + 2 * (reflected[index] - value));
      const expandedScore = objective(expanded);
      vertices[dimension] = expandedScore < reflectedScore
        ? evaluated(expanded)
        : { vector: reflected, score: reflectedScore };
      continue;
    }
    if (reflectedScore < secondWorst.score) {
      vertices[dimension] = { vector: reflected, score: reflectedScore };
      continue;
    }

    const outside = reflectedScore < worst.score;
    const contracted = centroid.map((value, index) =>
      outside
        ? value + 0.5 * (reflected[index] - value)
        : value + 0.5 * (worst.vector[index] - value)
    );
    const contractedScore = objective(contracted);
    if (contractedScore < (outside ? reflectedScore : worst.score)) {
      vertices[dimension] = { vector: contracted, score: contractedScore };
      continue;
    }

    for (let vertexIndex = 1; vertexIndex <= dimension; vertexIndex += 1) {
      const shrunk = vertices[vertexIndex].vector.map((value, index) =>
        best.vector[index] + 0.5 * (value - best.vector[index])
      );
      vertices[vertexIndex] = evaluated(shrunk);
    }
  }

  vertices.sort((a, b) => a.score - b.score);
  return {
    vector: vertices[0].vector,
    score: vertices[0].score,
    iterations: iteration,
    converged,
    simplexSpread: Math.max(...vertices.slice(1).map((vertex) =>
      vectorDistance(vertex.vector, vertices[0].vector, scales)
    ))
  };
}

export function fitTransitModel(inputPoints, analysis, options = {}) {
  const periodDays = Number(options.periodDays ?? analysis?.periodDays);
  const epoch = Number(options.epoch ?? analysis?.epoch);
  const durationHours = Number(options.durationHours ?? analysis?.durationHours);
  const depthFraction = Number(options.depthFraction ?? analysis?.depthFraction);

  if (!(periodDays > 0) || !Number.isFinite(periodDays)) throw new Error("A valid BLS orbital period is required for transit fitting.");
  if (!Number.isFinite(epoch)) throw new Error("A valid BLS transit epoch is required for transit fitting.");
  if (!(durationHours > 0) || !Number.isFinite(durationHours)) throw new Error("A valid BLS transit duration is required for transit fitting.");
  if (!(depthFraction > 0) || !Number.isFinite(depthFraction)) throw new Error("A valid transit depth is required for transit fitting.");

  const referenceFlux = Number(analysis?.baselineFlux);
  const robustNoise = Math.max(Number(analysis?.noisePpm) * 1e-6, 1e-7);
  if (!(referenceFlux > 0)) throw new Error("Transit fitting requires a positive analysis reference flux.");

  const points = (inputPoints || [])
    .filter((point) => Number.isFinite(point.time) && Number.isFinite(point.flux))
    .map((point) => ({
      ...point,
      normalized: Number.isFinite(point.normalized) ? point.normalized : point.flux / referenceFlux,
      normalizedError: Number.isFinite(point.error) && point.error > 0
        ? point.error / referenceFlux
        : null
    }))
    .sort((a, b) => a.time - b.time);

  const durationDays = durationHours / 24;
  const maxPoints = Math.max(120, Math.min(2400, Math.floor(Number(options.maxFitPoints) || 900)));
  const selected = selectTransitWindows(points, periodDays, epoch, durationDays, maxPoints);
  if (selected.length < 20) {
    throw new Error("At least 20 observations inside repeated transit windows and their local baselines are required for fitting.");
  }

  const times = selected.map((point) => point.time);
  const fluxes = selected.map((point) => point.normalized);
  const weights = selected.map((point) => {
    const sigma = Math.max(point.normalizedError || 0, robustNoise);
    return 1 / (sigma * sigma);
  });
  const limbDarkening = {
    u1: Number.isFinite(Number(options.limbDarkeningU1)) ? Number(options.limbDarkeningU1) : 0.3,
    u2: Number.isFinite(Number(options.limbDarkeningU2)) ? Number(options.limbDarkeningU2) : 0.2
  };
  const radiusInitial = clamp(Math.sqrt(depthFraction), 0.005, 0.35);
  const impactInitial = clamp(Number(options.impactParameter) || 0.3, 0, 0.9);
  const scaledAInitial = clamp(
    periodDays * Math.sqrt(Math.max(0.01, (1 + radiusInitial) ** 2 - impactInitial ** 2)) /
      (Math.PI * durationDays),
    1 + radiusInitial + 0.01,
    100
  );
  const baselineInitial = median(fluxes) - 1;
  const initial = [epoch, radiusInitial, impactInitial, scaledAInitial, baselineInitial];
  const steps = [
    Math.max(durationDays * 0.2, 1e-5),
    Math.max(radiusInitial * 0.12, 0.001),
    0.07,
    Math.max(scaledAInitial * 0.12, 0.1),
    Math.max(robustNoise * 0.5, 1e-5)
  ];
  const fixed = {
    periodDays,
    exposureDurationDays: Math.max(0, Number(options.exposureDurationDays) || 0),
    limbDarkening
  };
  const data = { times, fluxes, weights };
  const objective = (vector) => evaluateFit(vector, data, fixed, options).score;
  const optimized = nelderMead(initial, steps, objective, options);
  const evaluated = evaluateFit(optimized.vector, data, fixed, options);

  let simpleSquares = 0;
  for (let index = 0; index < fluxes.length; index += 1) {
    const residual = fluxes[index] - 1;
    simpleSquares += residual * residual * weights[index];
  }
  const degreesOfFreedom = Math.max(1, fluxes.length - optimized.vector.length);
  const residualRms = Math.sqrt(
    fluxes.reduce((sum, value, index) => sum + (value - evaluated.modelFlux[index]) ** 2, 0) / fluxes.length
  );

  return {
    method: "bounded Nelder-Mead fit of a quadratic-limb-darkened circular-orbit transit model",
    periodDays,
    periodHeldFixed: true,
    sampleCount: selected.length,
    fittedParameters: evaluated.parameters,
    iterations: optimized.iterations,
    converged: optimized.converged,
    objectiveWeightedMeanSquare: evaluated.score,
    noTransitWeightedMeanSquare: simpleSquares / weights.reduce((sum, value) => sum + value, 0),
    residualRms,
    degreesOfFreedom,
    exposureDurationDays: fixed.exposureDurationDays,
    exposureSubsamples: fixed.exposureDurationDays > 0
      ? Math.max(1, Math.min(31, Math.floor(Number(options.exposureSubsamples) || 7)))
      : 1,
    limbDarkening,
    uncertaintyStatus: "Not estimated; optimizer residuals are conditional on the fixed BLS period, adopted limb darkening, box-derived window and noise model.",
    points: selected.map((point, index) => ({
      time: point.time,
      observedFlux: point.normalized,
      modelFlux: evaluated.modelFlux[index],
      residual: point.normalized - evaluated.modelFlux[index]
    }))
  };
}
