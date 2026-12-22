// Numerical quadratic-limb-darkened transit model for a circular orbit.
// The occulted stellar flux is integrated in annuli over the unit stellar disk.
// This is an independent model component; it is not yet used to promote BLS
// detections to confirmed planets.

function gaussLegendre(order) {
  const nodes = new Float64Array(order);
  const weights = new Float64Array(order);
  const half = Math.ceil(order / 2);
  for (let index = 0; index < half; index += 1) {
    let root = Math.cos(Math.PI * (index + 0.75) / (order + 0.5));
    let derivative = 0;
    for (let iteration = 0; iteration < 30; iteration += 1) {
      let p0 = 1;
      let p1 = root;
      for (let degree = 2; degree <= order; degree += 1) {
        const p2 = ((2 * degree - 1) * root * p1 - (degree - 1) * p0) / degree;
        p0 = p1;
        p1 = p2;
      }
      derivative = order * (root * p1 - p0) / (root * root - 1);
      const next = root - p1 / derivative;
      if (Math.abs(next - root) < 1e-15) {
        root = next;
        break;
      }
      root = next;
    }
    const weight = 2 / ((1 - root * root) * derivative * derivative);
    nodes[index] = -root;
    nodes[order - 1 - index] = root;
    weights[index] = weight;
    weights[order - 1 - index] = weight;
  }
  return { nodes, weights };
}

const QUADRATURE_ORDER = 64;
const QUADRATURE = gaussLegendre(QUADRATURE_ORDER);

export function validateTransitParameters(parameters) {
  const period = Number(parameters.periodDays);
  const epoch = Number(parameters.epoch);
  const radiusRatio = Number(parameters.radiusRatio);
  const impactParameter = Number(parameters.impactParameter);
  const scaledSemiMajorAxis = Number(parameters.scaledSemiMajorAxis);
  const u1 = Number(parameters.limbDarkeningU1 ?? 0.3);
  const u2 = Number(parameters.limbDarkeningU2 ?? 0.2);

  if (!(period > 0) || !Number.isFinite(period)) throw new Error("Transit period must be positive and finite.");
  if (!Number.isFinite(epoch)) throw new Error("Transit epoch must be finite.");
  if (!(radiusRatio > 0) || !(radiusRatio < 1)) throw new Error("Planet-to-star radius ratio must lie between zero and one.");
  if (!(scaledSemiMajorAxis > 1 + radiusRatio)) {
    throw new Error("Scaled semi-major axis must place the orbit outside the stellar photosphere.");
  }
  if (!(impactParameter >= 0) || impactParameter >= 1 + radiusRatio) {
    throw new Error("Impact parameter must be between zero and the outer contact limit.");
  }
  if (!Number.isFinite(u1) || !Number.isFinite(u2) ||
      u1 < 0 || u1 + u2 > 1 || u1 + 2 * u2 < 0) {
    throw new Error("Quadratic limb-darkening coefficients are outside the physical Kipping bounds.");
  }
  return { period, epoch, radiusRatio, impactParameter, scaledSemiMajorAxis, u1, u2 };
}

export function quadraticLimbDarkeningIntensity(mu, u1 = 0.3, u2 = 0.2) {
  const clampedMu = Math.max(0, Math.min(1, Number(mu)));
  const oneMinusMu = 1 - clampedMu;
  return 1 - u1 * oneMinusMu - u2 * oneMinusMu * oneMinusMu;
}

function integrateAnnulusRange(lower, upper, separation, radiusRatio, u1, u2) {
  if (!(upper > lower)) return 0;
  const midpoint = (lower + upper) / 2;
  const halfWidth = (upper - lower) / 2;
  let integral = 0;

  for (let index = 0; index < QUADRATURE_ORDER; index += 1) {
    const radius = midpoint + halfWidth * QUADRATURE.nodes[index];
    const mu = Math.sqrt(Math.max(0, 1 - radius * radius));
    const intensity = quadraticLimbDarkeningIntensity(mu, u1, u2);
    let occultedFraction = 0;

    if (separation < 1e-14) {
      occultedFraction = radius <= radiusRatio ? 1 : 0;
    } else {
      const cosine = (radius * radius + separation * separation - radiusRatio * radiusRatio) /
        (2 * radius * separation);
      if (cosine <= -1) occultedFraction = 1;
      else if (cosine >= 1) occultedFraction = 0;
      else occultedFraction = Math.acos(cosine) / Math.PI;
    }
    integral += QUADRATURE.weights[index] * 2 * radius * intensity * occultedFraction;
  }
  return integral * halfWidth;
}

export function occultedFluxFraction(separation, radiusRatio, u1 = 0.3, u2 = 0.2) {
  const z = Math.max(0, Number(separation));
  const p = Number(radiusRatio);
  if (!Number.isFinite(z) || !(p > 0) || !Number.isFinite(p)) {
    throw new Error("Projected separation and radius ratio must be finite, with a positive radius ratio.");
  }
  if (z >= 1 + p) return 0;

  const totalStellarFlux = 1 - u1 / 3 - u2 / 6;
  let blocked = 0;

  // Rings completely enclosed by the planet.
  if (p > z) {
    blocked += integrateAnnulusRange(0, Math.min(1, p - z), z, p, u1, u2);
  }

  // Rings intersected by the planet boundary.
  const partialStart = Math.max(0, Math.abs(p - z));
  const partialEnd = Math.min(1, p + z);
  if (partialEnd > partialStart) {
    blocked += integrateAnnulusRange(partialStart, partialEnd, z, p, u1, u2);
  }

  return Math.max(0, Math.min(1, blocked / totalStellarFlux));
}

function projectedSeparation(time, parameters) {
  const { period, epoch, impactParameter, scaledSemiMajorAxis } = parameters;
  const cosInclination = impactParameter / scaledSemiMajorAxis;
  const phase = 2 * Math.PI * (((time - epoch) / period + 0.5) % 1 - 0.5);
  const sinPhase = Math.sin(phase);
  const cosPhase = Math.cos(phase);
  // Only the front-side conjunction produces a primary transit. At the
  // opposite conjunction the planet is behind the star, so no stellar flux
  // is occulted in this primary-transit model.
  if (cosPhase <= 0) return null;
  // For circular motion, z² = (a/R*)² [sin²(phase) + cos²(i) cos²(phase)].
  // cos(i)=b/(a/R*) for the impact parameter at mid-transit.
  return scaledSemiMajorAxis * Math.sqrt(
    sinPhase * sinPhase + cosInclination * cosInclination * cosPhase * cosPhase
  );
}

function transitFluxAtValidatedTime(observationTime, parameters) {
  const separation = projectedSeparation(observationTime, parameters);
  if (separation === null) return 1;
  return 1 - occultedFluxFraction(
    separation,
    parameters.radiusRatio,
    parameters.u1,
    parameters.u2
  );
}

export function transitFluxAtTime(time, inputParameters) {
  const parameters = validateTransitParameters(inputParameters);
  const observationTime = Number(time);
  if (!Number.isFinite(observationTime)) throw new Error("Observation time must be finite.");
  return transitFluxAtValidatedTime(observationTime, parameters);
}

export function transitLightCurve(times, inputParameters, options = {}) {
  const parameters = validateTransitParameters(inputParameters);
  const exposureDays = Math.max(0, Number(options.exposureDurationDays) || 0);
  const subsamples = exposureDays > 0
    ? Math.max(1, Math.min(31, Math.floor(Number(options.exposureSubsamples) || 7)))
    : 1;
  return Array.from(times, (value) => {
    const time = Number(value);
    if (!Number.isFinite(time)) throw new Error("Observation times must be finite.");
    if (subsamples === 1) return transitFluxAtValidatedTime(time, parameters);
    let sum = 0;
    for (let sample = 0; sample < subsamples; sample += 1) {
      const offset = ((sample + 0.5) / subsamples - 0.5) * exposureDays;
      sum += transitFluxAtValidatedTime(time + offset, parameters);
    }
    return sum / subsamples;
  });
}
