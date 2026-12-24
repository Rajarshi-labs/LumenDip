import assert from "node:assert/strict";
import {
  searchMastLightCurves,
  getMastLightCurveProducts,
  downloadMastProduct,
  readBoundedResponseBody
} from "../js/mast.js";
import {
  searchTessCutSectors,
  downloadTessCutCutout
} from "../js/tesscut.js";
import {
  parseFitsLightCurve,
  parseTessCutLightCurve
} from "../js/fits.js";
import { analyzeLightCurve } from "../js/analysis.js";

// Live, anonymous MAST validation. This is intentionally separate from the
// deterministic offline test suite: archive availability and public product
// versions can change independently of the application code.
const REQUEST = { timeoutMs: 60_000 };
const DOWNLOAD = { timeoutMs: 90_000, maxBytes: 100 * 1024 * 1024 };
const PI_MEN = {
  name: "Pi Mensae (TIC 261136679)",
  target: "TIC 261136679",
  ra: 84.2911879979852,
  dec: -80.4691197969941,
  sectors: [1, 4],
  periodDays: 6.267852
};
const WASP_126 = {
  name: "WASP-126 (TIC 25155310)",
  ra: 63.374706,
  dec: -69.226593
};
const K2_TARGET = {
  name: "TRAPPIST-1 (EPIC 246199087)",
  target: "246199087",
  campaign: 12
};

function sectorFromFilename(value) {
  const match = String(value || "").match(/(?:^|[-_])s0*(\d{1,3})(?:[-_]|$)/i);
  return match ? Number(match[1]) : null;
}

function shuffle(values, seed = 20261224) {
  const copy = [...values];
  let state = seed >>> 0;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

async function loadProductsForTarget(target, mission) {
  return searchMastLightCurves(target, mission, undefined, REQUEST);
}

async function findLightCurveProduct(target, mission, predicate, shouldStop = () => false) {
  const observations = await loadProductsForTarget(target, mission);
  const observationProductPairs = [];
  for (const observation of observations) {
    let products;
    try {
      products = await getMastLightCurveProducts(observation, undefined, REQUEST);
    } catch (error) {
      // CAOM target searches can include time-series observation rows whose
      // product list has no downloadable FITS light curve (for example, an
      // auxiliary K2 observation). Skip only that expected condition; keep
      // surfacing HTTP, timeout and malformed-response failures.
      if (/no FITS light-curve product was listed/i.test(error?.message || "")) continue;
      throw error;
    }
    for (const product of products) {
      if (predicate(product, observation)) {
        observationProductPairs.push({ observation, product });
      }
    }
    // Stop once the requested coverage is satisfied; do not fetch product
    // manifests for unrelated sectors/observations from the same target.
    if (shouldStop(observationProductPairs)) break;
  }
  return observationProductPairs;
}

async function downloadAndParse(product, label) {
  const buffer = await downloadMastProduct(product, undefined, DOWNLOAD);
  const parsed = parseFitsLightCurve(buffer, {
    excludeFlagged: false,
    fileName: product.productFilename
  });
  assert.ok(parsed.points.length >= 100, label + " returned too few finite cadences.");
  assert.ok(parsed.metadata.qualityColumnPresent,
    label + " did not expose the mission quality column.");
  assert.equal(parsed.metadata.timeReferenceKind, "BJD",
    label + " should retain the mission's barycentric time reference.");
  return parsed;
}

async function validateK2Campaign() {
  // STScI's K2 light-curve tutorial documents this public Campaign 12 product
  // URL directly. Use that canonical archive URL because the general CAOM
  // target search can omit K2 products for this older EPIC target.
  const filename = "ktwo246199087-c12_llc.fits";
  const url = "https://archive.stsci.edu/missions/k2/lightcurves/c12/246100000/99000/" + filename;
  const response = await fetch(url, {
    redirect: "follow",
    headers: { Accept: "application/fits, application/octet-stream" },
    signal: AbortSignal.timeout(90_000)
  });
  assert.ok(response.ok, "TRAPPIST-1 K2 Campaign 12 download failed with HTTP " + response.status + ".");
  const rawContentLength = response.headers.get("content-length");
  const contentLength = rawContentLength === null ? NaN : Number(rawContentLength);
  assert.ok(!Number.isFinite(contentLength) || contentLength <= 100 * 1024 * 1024,
    "TRAPPIST-1 K2 Campaign 12 product exceeds the configured 100 MB limit.");
  const buffer = await readBoundedResponseBody(response, 100 * 1024 * 1024);
  assert.ok(buffer.byteLength >= 2880,
    "TRAPPIST-1 K2 Campaign 12 product is too small to contain a FITS header.");
  const parsed = parseFitsLightCurve(buffer, {
    excludeFlagged: false,
    fileName: filename
  });
  assert.equal(parsed.metadata.fluxColumn, "PDCSAP_FLUX");
  assert.ok(["KEPLER", "K2"].includes(String(parsed.metadata.mission).toUpperCase()),
    "K2 light-curve product should be recognized as a Kepler-family FITS product.");
  assert.ok(parsed.metadata.qualityColumnPresent,
    "K2 product should expose a mission quality column.");
  assert.ok(parsed.points.length >= 1_000,
    "TRAPPIST-1 Campaign 12 should contain a substantial long-cadence sample.");

  return {
    target: K2_TARGET.name,
    mission: "K2",
    campaign: K2_TARGET.campaign,
    filename,
    sourceUrl: url,
    downloadedBytes: buffer.byteLength,
    rows: parsed.points.length,
    rejectedInvalid: parsed.metadata.rejectedInvalidCount,
    fluxColumn: parsed.metadata.fluxColumn,
    timeSystem: parsed.metadata.timeSystem,
    qualityColumnPresent: parsed.metadata.qualityColumnPresent
  };
}

async function validateTessSPOCMultiSector() {
  const products = await findLightCurveProduct(
    PI_MEN.target,
    "TESS",
    (product) => [1, 4].includes(sectorFromFilename(product.productFilename)) &&
      /-0120-.*_lc\.fits$/i.test(product.productFilename || ""),
    (matches) => PI_MEN.sectors.every((sector) =>
      matches.some((item) => sectorFromFilename(item.product.productFilename) === sector))
  );

  const bySector = new Map();
  for (const item of products) {
    const sector = sectorFromFilename(item.product.productFilename);
    if (!bySector.has(sector)) bySector.set(sector, item);
  }

  const parsedBySector = [];
  for (const sector of PI_MEN.sectors) {
    const item = bySector.get(sector);
    assert.ok(item, "MAST did not return a 2-minute SPOC light curve for Pi Mensae Sector " + sector + ".");
    const parsed = await downloadAndParse(item.product, "Pi Mensae TESS SPOC Sector " + sector);
    assert.equal(parsed.metadata.mission, "TESS");
    assert.equal(parsed.metadata.fluxColumn, "PDCSAP_FLUX");
    assert.equal(parsed.metadata.timeSystem, "TDB");
    assert.ok(parsed.points.length >= 500,
      "Pi Mensae Sector " + sector + " returned fewer than 500 finite light-curve cadences.");
    parsedBySector.push({
      sector,
      product: item.product.productFilename,
      parsed
    });
  }

  const combined = parsedBySector.flatMap((item) => item.parsed.points)
    .sort((left, right) => left.time - right.time);
  const cleanResult = analyzeLightCurve(combined, {
    minPeriodDays: 5.5,
    maxPeriodDays: 7,
    maxPeriodTrials: 6000,
    maxRefinementPeaks: 16,
    refinementSteps: 40,
    bins: 256,
    oversample: 5,
    excludeFlagged: true,
    bootstrapTrialsPerBlock: 0
  });
  const periodErrorMinutes = cleanResult.periodDays
    ? Math.abs(cleanResult.periodDays - PI_MEN.periodDays) * 24 * 60
    : Infinity;
  assert.ok(cleanResult.periodDays,
    "the combined Pi Mensae TESS sectors should produce a repeated transit period.");
  assert.ok(periodErrorMinutes <= 20,
    "the combined multi-sector TESS light curve should recover Pi Mensae c near 6.267852 days; got " +
      cleanResult.periodDays + " d (" + periodErrorMinutes.toFixed(2) + " min error).");
  assert.ok(cleanResult.eventCount >= 3,
    "the multi-sector result should be supported by repeated observed transit events.");

  const scrambledFlux = shuffle(cleanResult.points.map((point) => point.flux));
  const scrambled = cleanResult.points.map((point, index) => ({
    time: point.time,
    flux: scrambledFlux[index],
    error: point.error,
    quality: point.quality
  }));
  const negativeControl = analyzeLightCurve(scrambled, {
    minPeriodDays: 5.5,
    maxPeriodDays: 7,
    maxPeriodTrials: 6000,
    maxRefinementPeaks: 16,
    refinementSteps: 40,
    bins: 256,
    oversample: 5,
    excludeFlagged: true,
    bootstrapTrialsPerBlock: 0
  });
  const negativeControlErrorMinutes = negativeControl.periodDays
    ? Math.abs(negativeControl.periodDays - PI_MEN.periodDays) * 24 * 60
    : Infinity;
  assert.ok(negativeControlErrorMinutes > 20,
    "the time-scrambled TESS negative control must not recover the Pi Mensae c period within 20 minutes.");
  assert.equal(negativeControl.candidate, false,
    "time-scrambled photometry must not receive a planet-candidate label.");

  return {
    target: PI_MEN.name,
    mission: "TESS",
    author: "SPOC",
    sectors: parsedBySector.map((item) => ({
      sector: item.sector,
      filename: item.product,
      rows: item.parsed.points.length,
      rejectedInvalid: item.parsed.metadata.rejectedInvalidCount,
      fluxColumn: item.parsed.metadata.fluxColumn,
      timeSystem: item.parsed.metadata.timeSystem
    })),
    combinedRows: combined.length,
    recoveredPeriodDays: cleanResult.periodDays,
    referencePeriodDays: PI_MEN.periodDays,
    periodErrorMinutes: Number(periodErrorMinutes.toFixed(2)),
    events: cleanResult.eventCount,
    negativeControlRecoveredPeriodDays: negativeControl.periodDays,
    negativeControlErrorMinutes: Number(negativeControlErrorMinutes.toFixed(2)),
    negativeControlCandidate: negativeControl.candidate
  };
}

async function validateTessCutTarget(target, requiredSectors = []) {
  const sectors = await searchTessCutSectors(target.ra, target.dec, undefined, REQUEST);
  assert.ok(sectors.length > 0, "MAST TESSCut found no sectors for " + target.name + ".");
  const sectorNumbers = [...new Set(sectors.map((item) => item.sector))];
  for (const sector of requiredSectors) {
    assert.ok(sectorNumbers.includes(sector),
      target.name + " is expected to have TESSCut coverage in Sector " + sector + ".");
  }

  const selected = requiredSectors.length
    ? requiredSectors
    : [sectorNumbers[0]];
  const parsedSectors = [];
  for (const sector of selected) {
    const cutout = await downloadTessCutCutout(
      target.ra,
      target.dec,
      sector,
      undefined,
      { size: 10, timeoutMs: 90_000, maxBytes: 100 * 1024 * 1024 }
    );
    assert.ok(cutout.files.length > 0,
      target.name + " Sector " + sector + " returned no FITS pixel products.");
    const file = cutout.files[0];
    const parsed = parseTessCutLightCurve(file.buffer, {
      targetCoordinates: { ra: target.ra, dec: target.dec },
      apertureMode: "wcs",
      apertureRadiusPixels: 1.5,
      backgroundMode: "median",
      excludeFlagged: true,
      fileName: file.name
    });
    assert.equal(parsed.metadata.mission, "TESS");
    assert.equal(parsed.metadata.sector, sector);
    assert.equal(parsed.metadata.timeSystem, "TDB");
    assert.ok(parsed.points.length >= 10);
    assert.ok(parsed.points.every((point) =>
      Number.isFinite(point.time) && Number.isFinite(point.flux) &&
      Number.isFinite(point.error) && point.flux > 0
    ), target.name + " produced invalid TESSCut photometry.");
    assert.ok(parsed.metadata.aperturePixelCount > 0);
    assert.ok(parsed.metadata.backgroundApplied);
    assert.ok(parsed.metadata.backgroundPixelCount >= 3);
    assert.equal(parsed.metadata.apertureMethod, "WCS-centred circular aperture");

    parsedSectors.push({
      sector,
      filename: file.name,
      cadences: parsed.points.length,
      aperturePixels: parsed.metadata.aperturePixelCount,
      backgroundPixels: parsed.metadata.backgroundPixelCount,
      firstTime: parsed.points[0].time,
      lastTime: parsed.points.at(-1).time
    });
  }

  return {
    target: target.name,
    coordinates: { ra: target.ra, dec: target.dec },
    availableSectors: sectorNumbers,
    validatedSectors: parsedSectors
  };
}

process.stdout.write("Validating TRAPPIST-1 K2 Campaign 12 FITS…\n");
const k2 = await validateK2Campaign();
process.stdout.write("Validating Pi Mensae TESS SPOC Sectors 1 and 4…\n");
const tessSpoc = await validateTessSPOCMultiSector();
process.stdout.write("Validating Pi Mensae TESSCut Sectors 1 and 4…\n");
const piMenCutouts = await validateTessCutTarget(PI_MEN, PI_MEN.sectors);
process.stdout.write("Validating WASP-126 TESSCut…\n");
const wasp126Cutout = await validateTessCutTarget(WASP_126);

process.stdout.write(JSON.stringify({
  status: "PASS",
  source: "Anonymous public MAST archive and TESSCut",
  checks: [
    "K2 Campaign 12 real FITS product parsing and quality-column handling",
    "TESS SPOC PDCSAP multi-sector FITS parsing and known-period recovery",
    "TESS time-scrambled negative control",
    "Pi Mensae TESSCut multi-sector WCS aperture and local-background photometry",
    "WASP-126 TESSCut second-target WCS aperture and local-background photometry"
  ],
  k2,
  tessSpoc,
  tessCut: [piMenCutouts, wasp126Cutout]
}, null, 2) + "\n");
