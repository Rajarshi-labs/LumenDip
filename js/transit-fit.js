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

function invertMatrix(matrix) {
  const size = matrix.length;
  const augmented = matrix.map((row, index) => [
    ...row,
    ...Array.from({ length: size }, (_, column) => Number(index === column))
  ]);
  for (let column = 0; column < size; column += 1) {
    let pivotRow = column;
    for (let row = column + 1; row < size; row += 1) {
      if (Math.abs(augmented[row][column]) > Math.abs(augmented[pivotRow][column])) pivotRow = row;
    }
    const pivot = augmented[pivotRow][column];
    if (!Number.isFinite(pivot) || Math.abs(pivot) < 1e-12) return null;
    [augmented[column], augmented[pivotRow]] = [augmented[pivotRow], augmented[column]];
    for (let index = 0; index < 2 * size; index += 1) augmented[column][index] /= pivot;
    for (let row = 0; row < size; row += 1) {
      if (row === column) continue;
      const factor = augmented[row][column];
      for (let index = 0; index < 2 * size; index += 1) {
        augmented[row][index] -= factor * augmented[column][index];
      }
    }
  }
  return augmented.map((row) => row.slice(size));
}

function estimateConditionalUncertainties(vector, data, fixed, options, fitted) {
  const scales = [
    Math.max(fixed.durationDays, 1e-3),
    Math.max(Math.abs(vector[1]), 0.01),
    1,
    Math.max(Math.abs(vector[3]), 0.5),
    Math.max(fixed.noise, 1e-4)
  ];
  const matrix = Array.from({ length: vector.length }, () => Array(vector.length).fill(0));
  const derivatives = [];
  const fraction = 1e-4;

  for (let parameter = 0; parameter < vector.length; parameter += 1) {
    const step = scales[parameter] * fraction;
    const plus = vector.slice();
    const minus = vector.slice();
    plus[parameter] += step;
    minus[parameter] -= step;
    const high = evaluateFit(plus, data, fixed, options);
    const low = evaluateFit(minus, data, fixed, options);
    if (!high.modelFlux || !low.modelFlux) return null;
    derivatives.push(high.modelFlux.map((value, index) =>
      (value - low.modelFlux[index]) / (2 * fraction)
    ));
  }

  let chiSquared = 0;
  let totalWeight = 0;
  for (let point = 0; point < data.fluxes.length; point += 1) {
    const residual = data.fluxes[point] - fitted.modelFlux[point];
    chiSquared += residual * residual * data.weights[point];
    totalWeight += data.weights[point];
    for (let row = 0; row < vector.length; row += 1) {
      for (let column = 0; column < vector.length; column += 1) {
        matrix[row][column] += derivatives[row][point] * derivatives[column][point] * data.weights[point];
      }
    }
  }

  const covariance = invertMatrix(matrix);
  if (!covariance) return null;
  const degreesOfFreedom = Math.max(1, data.fluxes.length - vector.length);
  const reducedChiSquared = chiSquared / degreesOfFreedom;
  const inflation = Math.sqrt(Math.max(1, reducedChiSquared));
  const standardErrors = covariance.map((row, index) => {
    const variance = row[index] * scales[index] * scales[index];
    return Number.isFinite(variance) && variance > 0 ? Math.sqrt(variance) * inflation : null;
  });
  if (standardErrors.some((value) => value === null)) return null;

  // A finite inverse is not automatically an identifiable parameter set.
  // Reject covariance estimates whose errors span the physical parameter domain.
  const fittedParameters = buildParameters(vector, fixed.periodDays, fixed.limbDarkening);
  if (
    standardErrors[0] > fixed.periodDays * 0.1 ||
    standardErrors[1] > Math.max(0.01, fittedParameters.radiusRatio * 0.5) ||
    standardErrors[2] > 1 + fittedParameters.radiusRatio ||
    standardErrors[3] > fittedParameters.scaledSemiMajorAxis ||
    standardErrors[4] > 0.05
  ) return null;
  return {
    standardErrors: {
      epochDays: standardErrors[0],
      radiusRatio: standardErrors[1],
      impactParameter: standardErrors[2],
      scaledSemiMajorAxis: standardErrors[3],
      baselineOffset: standardErrors[4]
    },
    chiSquared,
    reducedChiSquared,
    inflationFactor: inflation,
    degreesOfFreedom
  };
}

function nelderMead(initial, steps, objective, options = {}) {
  const dimension = initial.length;
  const maximumIterations = Math.max(100, Math.min(2000, Math.floor(Number(options.maxIterations) || 500)));
  const scoreTolerance = Math.max(1e-12, Number(options.scoreTolerance) || 1e-8);
  const parameterTolerance = Math.max(1e-7, Number(options.parameterTolerance) || 1e-3);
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
  if (!Array.isArray(inputPoints)) {
    throw new Error("Transit fitting observations must be supplied as an array.");
  }

  const periodDays = Number(options.periodDays ?? analysis?.periodDays);
  const epoch = Number(options.epoch ?? analysis?.epoch);
  const durationHours = Number(options.durationHours ?? analysis?.durationHours);
  const depthFraction = Number(options.depthFraction ?? analysis?.depthFraction);

  if (!(periodDays > 0) || !Number.isFinite(periodDays)) throw new Error("A valid BLS orbital period is required for transit fitting.");
  if (!Number.isFinite(epoch)) throw new Error("A valid BLS transit epoch is required for transit fitting.");
  if (!(durationHours > 0) || !Number.isFinite(durationHours)) throw new Error("A valid BLS transit duration is required for transit fitting.");
  if (!(depthFraction > 0) || !(depthFraction < 1) || !Number.isFinite(depthFraction)) {
    throw new Error("Transit depth must be greater than zero and less than one for a physical planet-transit fit.");
  }

  const durationDays = durationHours / 24;
  if (!(durationDays < periodDays / 2)) {
    throw new Error("Transit duration must be shorter than half the orbital period.");
  }

  const referenceFlux = Number(analysis?.baselineFlux);
  if (!(referenceFlux > 0) || !Number.isFinite(referenceFlux)) {
    throw new Error("Transit fitting requires a finite positive analysis reference flux.");
  }
  const noisePpm = Number(analysis?.noisePpm);
  if (!(noisePpm > 0) || !Number.isFinite(noisePpm)) {
    throw new Error("Transit fitting requires a finite positive robust noise estimate from the analysis.");
  }
  const robustNoise = Math.max(noisePpm * 1e-6, 1e-7);
  if (!(robustNoise > 0) || !Number.isFinite(robustNoise)) {
    throw new Error("The analysis noise estimate is outside the supported numeric range for transit fitting.");
  }

  const exposureDurationDays = options.exposureDurationDays === undefined ||
      options.exposureDurationDays === null
    ? 0
    : Number(options.exposureDurationDays);
  if (!(exposureDurationDays >= 0) || !Number.isFinite(exposureDurationDays)) {
    throw new Error("Exposure duration must be finite and non-negative.");
  }

  const points = inputPoints
    .filter((point) => point && typeof point === "object" &&
      Number.isFinite(point.time) && Number.isFinite(point.flux))
    .map((point) => {
      const normalized = Number.isFinite(point.normalized)
        ? point.normalized
        : point.flux / referenceFlux;
      const normalizedErrorValue = Number.isFinite(point.error) && point.error > 0
        ? point.error / referenceFlux
        : null;
      return {
        ...point,
        normalized,
        normalizedError: Number.isFinite(normalizedErrorValue) && normalizedErrorValue > 0
          ? normalizedErrorValue
          : null
      };
    })
    .filter((point) => Number.isFinite(point.normalized))
    .sort((a, b) => a.time - b.time);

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
  if (!weights.some((weight) => Number.isFinite(weight) && weight > 0)) {
    throw new Error("Transit fitting cannot form finite positive weights; the supplied uncertainties are too large for this numeric range.");
  }

  const limbDarkening = {
    u1: options.limbDarkeningU1 === undefined ? 0.3 : Number(options.limbDarkeningU1),
    u2: options.limbDarkeningU2 === undefined ? 0.2 : Number(options.limbDarkeningU2)
  };
  if (!Number.isFinite(limbDarkening.u1) || !Number.isFinite(limbDarkening.u2)) {
    throw new Error("Limb-darkening coefficients must be finite numbers.");
  }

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
    exposureDurationDays,
    limbDarkening
  };
  const data = { times, fluxes, weights };
  fixed.durationDays = durationDays;
  fixed.noise = robustNoise;

  // Validate the initial physical model before starting the optimizer. Invalid
  // limb-darkening coefficients must not turn every objective evaluation into
  // Infinity and fail later while assembling residuals.
  validateTransitParameters(buildParameters(initial, periodDays, limbDarkening));

  const objective = (vector) => evaluateFit(vector, data, fixed, options).score;
  const optimized = nelderMead(initial, steps, objective, options);
  const evaluated = evaluateFit(optimized.vector, data, fixed, options);
  if (!evaluated.parameters || !Array.isArray(evaluated.modelFlux) ||
      !Number.isFinite(evaluated.score) ||
      evaluated.modelFlux.length !== fluxes.length ||
      !evaluated.modelFlux.every(Number.isFinite)) {
    throw new Error("Transit fitting failed to produce a finite physical model; check the observation uncertainties and model settings.");
  }

  let simpleSquares = 0;
  for (let index = 0; index < fluxes.length; index += 1) {
    const residual = fluxes[index] - 1;
    simpleSquares += residual * residual * weights[index];
  }
  const degreesOfFreedom = Math.max(1, fluxes.length - optimized.vector.length);
  const residualRms = Math.sqrt(
    fluxes.reduce((sum, value, index) => sum + (value - evaluated.modelFlux[index]) ** 2, 0) / fluxes.length
  );
  const conditionalUncertainty = optimized.converged
    ? estimateConditionalUncertainties(optimized.vector, data, fixed, options, evaluated)
    : null;

  return {
    method: "bounded Nelder-Mead fit of a quadratic-limb-darkened circular-orbit transit model",
    periodDays,
    periodHeldFixed: true,
    sampleCount: selected.length,
    fittedParameters: evaluated.parameters,
    iterations: optimized.iterations,
    converged: optimized.converged,
    optimizerStatus: optimized.converged ? "converged" : "maximum-iterations-or-simplex-stall",
    objectiveWeightedMeanSquare: evaluated.score,
    noTransitWeightedMeanSquare: simpleSquares / weights.reduce((sum, value) => sum + value, 0),
    residualRms,
    degreesOfFreedom,
    conditionalUncertainties: conditionalUncertainty?.standardErrors ?? null,
    uncertaintyDiagnostics: conditionalUncertainty ? {
      method: "inverse weighted numerical Jacobian (local linear approximation)",
      chiSquared: conditionalUncertainty.chiSquared,
      reducedChiSquared: conditionalUncertainty.reducedChiSquared,
      inflationFactor: conditionalUncertainty.inflationFactor,
      degreesOfFreedom: conditionalUncertainty.degreesOfFreedom,
      scope: "Conditional on fixed BLS period, fixed quadratic limb-darkening coefficients, circular orbit, selected transit windows and adopted per-point error/noise floor."
    } : null,
    exposureDurationDays: fixed.exposureDurationDays,
    exposureSubsamples: fixed.exposureDurationDays > 0
      ? Math.max(1, Math.min(31, Math.floor(Number(options.exposureSubsamples) || 7)))
      : 1,
    limbDarkening,
    uncertaintyStatus: conditionalUncertainty
      ? "Conditional local-linear errors available; not full astrophysical uncertainties."
      : optimized.converged
        ? "Conditional errors unavailable because the local weighted Jacobian is singular, ill-conditioned or spans a physical parameter domain."
        : "Conditional errors withheld because the optimizer did not converge.",
    points: selected.map((point, index) => ({
      time: point.time,
      observedFlux: point.normalized,
      modelFlux: evaluated.modelFlux[index],
      residual: point.normalized - evaluated.modelFlux[index]
    }))
  };
}
