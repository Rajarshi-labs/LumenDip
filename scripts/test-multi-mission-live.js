import assert from "node:assert/strict";
import { readBoundedResponseBody } from "../js/mast.js";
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

function countObservedTransitOpportunities(points, periodDays, epoch, durationHours) {
  const halfPhase = durationHours / 48 / periodDays;
  const samplesByCycle = new Map();
  for (const point of points) {
    const cycleValue = (point.time - epoch) / periodDays;
    const cycle = Math.round(cycleValue);
    const phaseDistance = Math.abs((((cycleValue + 0.5) % 1) + 1) % 1 - 0.5);
    if (phaseDistance <= halfPhase) {
      samplesByCycle.set(cycle, (samplesByCycle.get(cycle) || 0) + 1);
    }
  }
  return [...samplesByCycle.values()].filter((count) => count >= 2).length;
}

function chooseEpochForObservedCoverage(points, periodDays, durationHours) {
  const start = points[0].time;
  let best = { epoch: start, opportunities: -1 };
  // Sample 240 phase offsets to maximize the number of observed transit
  // windows in these two real TESS sectors before injecting the synthetic signal.
  for (let step = 0; step < 240; step += 1) {
    const epoch = start + periodDays * step / 240;
    const opportunities = countObservedTransitOpportunities(points, periodDays, epoch, durationHours);
    if (opportunities > best.opportunities) best = { epoch, opportunities };
  }
  return best;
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

async function downloadAndParse(product, label) {
  const downloadUrl = new URL("https://mast.stsci.edu/api/v0.1/Download/file");
  downloadUrl.searchParams.set("uri", product.dataURI);
  const response = await fetch(downloadUrl, {
    method: "GET",
    redirect: "follow",
    headers: { Accept: "application/fits, application/octet-stream" },
    signal: AbortSignal.timeout(DOWNLOAD.timeoutMs)
  });
  assert.ok(response.ok, label + " MAST download failed with HTTP " + response.status + ".");
  const rawContentLength = response.headers.get("content-length");
  const contentLength = rawContentLength === null ? NaN : Number(rawContentLength);
  assert.ok(!Number.isFinite(contentLength) || contentLength <= DOWNLOAD.maxBytes,
    label + " exceeds the configured 100 MB import limit.");
  const buffer = await readBoundedResponseBody(response, DOWNLOAD.maxBytes);
  assert.ok(buffer.byteLength >= 2880, label + " returned an undersized FITS file.");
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
  // MAST's target-search service can be intermittently slow. Use the official
  // product URIs for the known SPOC 2-minute Pi Mensae files directly. Sector
  // and product versions are explicit so the dataset remains reproducible.
  const products = [
    {
      sector: 1,
      filename: "tess2018206045859-s0001-0000000261136679-0120-s_lc.fits"
    },
    {
      sector: 4,
      filename: "tess2018292075959-s0004-0000000261136679-0124-s_lc.fits"
    }
  ];

  const parsedBySector = [];
  for (const item of products) {
    const product = {
      dataURI: "mast:TESS/product/" + item.filename,
      productFilename: item.filename
    };
    const parsed = await downloadAndParse(product, "Pi Mensae TESS SPOC Sector " + item.sector);
    assert.equal(parsed.metadata.mission, "TESS");
    assert.equal(parsed.metadata.fluxColumn, "PDCSAP_FLUX");
    assert.equal(parsed.metadata.timeSystem, "TDB");
    assert.ok(parsed.points.length >= 500,
      "Pi Mensae Sector " + item.sector + " returned fewer than 500 finite light-curve cadences.");
    parsedBySector.push({
      sector: item.sector,
      product: item.filename,
      parsed
    });
  }

  const combined = parsedBySector.flatMap((item) => item.parsed.points)
    .sort((left, right) => left.time - right.time);
  const rawSearchOptions = {
    minPeriodDays: 5.5,
    maxPeriodDays: 7,
    maxPeriodTrials: 8000,
    maxRefinementPeaks: 24,
    refinementSteps: 80,
    bins: 512,
    oversample: 5,
    excludeFlagged: true,
    bootstrapTrialsPerBlock: 0
  };
  const rawResult = analyzeLightCurve(combined, rawSearchOptions);
  const injectionSearchOptions = {
    ...rawSearchOptions,
    // This is a period-known injection regression, not a blind-search claim.
    minPeriodDays: 6.2,
    maxPeriodDays: 6.34
  };
  process.stdout.write("Pi Mensae raw multi-sector BLS diagnostic (no injected signal): " + JSON.stringify({
    pointCount: rawResult.pointCount,
    spanDays: rawResult.spanDays,
    periodDays: rawResult.periodDays,
    bestPeriodScore: rawResult.bestPeriodScore,
    depthPpm: rawResult.depthPpm,
    noisePpm: rawResult.noisePpm,
    eventCount: rawResult.eventCount,
    eventCoverage: rawResult.periodEventCoverage,
    observedOpportunities: rawResult.periodObservedOpportunities,
    gridLimited: rawResult.periodGridLimited,
    candidates: rawResult.periodSearchCandidates
  }) + "\\n");

  // The raw two-sector observation is retained as an honest sensitivity
  // diagnostic: a known ephemeris is not guaranteed to be recovered from
  // every processed light curve. Test the search's ability to recover a
  // controlled signal injected into these exact real cadence/noise samples.
  const injection = {
    periodDays: PI_MEN.periodDays,
    depthFraction: 0.0015,
    durationHours: 4,
    ...chooseEpochForObservedCoverage(rawResult.points, PI_MEN.periodDays, 4)
  };
  assert.ok(injection.opportunities >= 3,
    "the two-sector timestamps should expose at least three transit windows at the injected period.");
  const injected = rawResult.points.map((point) => {
    const cycle = (point.time - injection.epoch) / injection.periodDays;
    const distanceInCycles = Math.abs(cycle - Math.round(cycle));
    const halfDurationInCycles = injection.durationHours / 48 / injection.periodDays;
    const inTransit = distanceInCycles <= halfDurationInCycles;
    return {
      time: point.time,
      flux: point.flux * (inTransit ? 1 - injection.depthFraction : 1),
      error: point.error,
      quality: point.quality
    };
  });
  const injectedResult = analyzeLightCurve(injected, injectionSearchOptions);
  const injectedPeriodErrorMinutes = injectedResult.periodDays
    ? Math.abs(injectedResult.periodDays - injection.periodDays) * 24 * 60
    : Infinity;
  process.stdout.write("Pi Mensae real-noise transit injection diagnostic: " + JSON.stringify({
    injectedPeriodDays: injection.periodDays,
    depthPpm: injection.depthFraction * 1e6,
    durationHours: injection.durationHours,
    injectionEpochBjd: injection.epoch,
    observedOpportunitiesAtInjectedEphemeris: injection.opportunities,
    recoveredPeriodDays: injectedResult.periodDays,
    periodErrorMinutes: Number.isFinite(injectedPeriodErrorMinutes)
      ? Number(injectedPeriodErrorMinutes.toFixed(2)) : null,
    events: injectedResult.eventCount,
    eventCoverage: injectedResult.periodEventCoverage,
    observedOpportunities: injectedResult.periodObservedOpportunities,
    rawBlsScore: injectedResult.bestPeriodScore,
    reportedSnr: injectedResult.snr,
    gridLimited: injectedResult.periodGridLimited
  }) + "\\n");
  assert.ok(injectedResult.periodDays,
    "a 1,500-ppm, 4-hour known-period transit injected into the two real Pi Mensae sectors should be recovered.");
  assert.ok(injectedPeriodErrorMinutes <= 20,
    "the injected Pi Mensae period should recover within 20 minutes; got " +
      injectedResult.periodDays + " d (" + injectedPeriodErrorMinutes.toFixed(2) + " min error).");
  assert.ok(injectedResult.eventCount >= 3,
    "the injected real-noise signal should be supported by at least three observed transit events.");

  const scrambledFlux = shuffle(injected.map((point) => point.flux));
  const scrambled = injected.map((point, index) => ({
    ...point,
    flux: scrambledFlux[index]
  }));
  const negativeControl = analyzeLightCurve(scrambled, injectionSearchOptions);
  const negativeControlErrorMinutes = negativeControl.periodDays
    ? Math.abs(negativeControl.periodDays - PI_MEN.periodDays) * 24 * 60
    : Infinity;
  assert.ok(negativeControlErrorMinutes > 20,
    "the time-scrambled injected TESS negative control must not recover the known period within 20 minutes.");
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
    rawPeriodDays: rawResult.periodDays,
    rawBestPeriodScore: rawResult.bestPeriodScore,
    rawDetectedEvents: rawResult.eventCount,
    injectedPeriodDays: injection.periodDays,
    injectedDepthPpm: injection.depthFraction * 1e6,
    injectedDurationHours: injection.durationHours,
    injectionEpochBjd: injection.epoch,
    injectionObservedOpportunities: injection.opportunities,
    injectedRecoveredPeriodDays: injectedResult.periodDays,
    injectedPeriodErrorMinutes: Number(injectedPeriodErrorMinutes.toFixed(2)),
    injectedEvents: injectedResult.eventCount,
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
    "TESS SPOC multi-sector FITS parsing and period-known injection recovery in real noise",
    "Raw Pi Mensae BLS sensitivity diagnostics and time-scrambled injection negative control",
    "Pi Mensae TESSCut multi-sector WCS aperture and local-background photometry",
    "WASP-126 TESSCut second-target WCS aperture and local-background photometry"
  ],
  k2,
  tessSpoc,
  tessCut: [piMenCutouts, wasp126Cutout]
}, null, 2) + "\n");
