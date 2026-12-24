import { parseLightCurve } from "./parser.js";
import { MAX_IMPORT_BYTES } from "./limits.js";
import { parseFitsLightCurve, parseTessCutLightCurve } from "./fits.js";
import { AnalysisWorkerClient } from "./analysis-client.js";
import { foldLightCurve } from "./analysis.js";
import { drawLightCurve, drawPhaseCurve } from "./chart.js";
import { searchMastLightCurves, getMastLightCurveProducts, downloadMastProduct, searchExoplanetArchive } from "./mast.js";
import { searchGaiaDR3 } from "./catalogs.js";
import { searchTessCutSectors, downloadTessCutCutout } from "./tesscut.js";

const $ = (id) => document.getElementById(id);
const state = {
  points: [], analysis: null, mode: "normalized", fileName: "No dataset loaded",
  metadata: null, analysisId: 0, loadId: 0, searchId: 0,
  mastAbort: null, importAbort: null, tessAbort: null, tessRequestId: 0,
  mastCoordinates: null, tessSectors: [], tessProducts: []
};
const number = (value, digits = 2) => Number.isFinite(value) ? value.toFixed(digits) : "—";
function setStatus(message, kind = "info") {
  const node = $("status");
  node.textContent = message;
  node.dataset.kind = kind;
}
const analysisClient = new AnalysisWorkerClient();
function runAnalysis(points, options) {
  return analysisClient.run(points, options);
}
function beginDatasetLoad(reason = "Superseded by a newer dataset request.") {
  state.loadId += 1;
  state.analysisId += 1;
  state.searchId += 1;
  analysisClient.cancel(reason);
  state.mastAbort?.abort();
  state.mastAbort = null;
  state.importAbort?.abort();
  state.importAbort = null;
  state.tessRequestId += 1;
  state.tessAbort?.abort();
  state.tessAbort = null;
  state.tessProducts = [];
  $("tesscut-search").disabled = false;
  $("tesscut-sector-results").querySelectorAll("button").forEach((button) => {
    button.disabled = false;
    button.classList.remove("loading");
  });
  $("tesscut-product-results").replaceChildren();
  return state.loadId;
}

function render() {
  const a = state.analysis;
  $("dataset-name").textContent = state.fileName;
  $("point-count").textContent = a ? a.pointCount.toLocaleString() : "—";
  $("baseline").textContent = a ? number(a.baselineFlux, 6) : "—";
  $("depth").textContent = a ? number(a.depthPpm, 0) + " ppm" : "—";
  $("snr").textContent = a ? number(a.snr, 1) + "σ" : "—";
  $("period").textContent = a?.periodDays ? number(a.periodDays, 5) + " d" : "Not constrained";
  $("duration").textContent = a?.durationHours ? number(a.durationHours, 2) + " h" : "—";
  $("radius").textContent = a?.radiusEarth ? number(a.radiusEarth, 2) + " R⊕*" : "—";
  $("events").textContent = a ? String(a.eventCount) : "—";
  $("result-title").textContent = a ? a.status : "Waiting for observations";
  const notes = [];
  if (state.metadata?.mission) notes.push("Archive: " + state.metadata.mission + ".");
  if (state.metadata?.benchmark && a?.periodDays) {
    const reference = state.metadata.referencePeriodDays;
    const deltaSeconds = Math.abs(a.periodDays - reference) * 86400;
    notes.push("Known-target benchmark: " + (state.metadata.benchmarkTarget || "confirmed planet") + " reference " + reference.toFixed(8) +
      " d; LumenDip estimate " + a.periodDays.toFixed(7) + " d (absolute difference " +
      deltaSeconds.toFixed(1) + " s).");
    notes.push("This test uses a preselected " + state.metadata.searchRangeDays[0] + "–" +
      state.metadata.searchRangeDays[1] + " d period range informed by the published period. " +
      "It is a target-specific regression check, not a blind discovery or planet confirmation.");
  }
  if (state.metadata?.fluxColumn) notes.push("Flux column: " + state.metadata.fluxColumn + ".");
  if (a?.periodDays && Number.isFinite(a.periodEventCoverage)) {
    const percent = (a.periodEventCoverage * 100).toFixed(0);
    notes.push("Alias-aware period ranking: the selected period is consistent with " +
      a.eventCount + " of " + a.periodObservedOpportunities +
      " observable transit windows (" + percent + "% coverage). " +
      "The ranking discounts peaks that explain only a minority of observable events; this is a search heuristic, not a false-alarm probability.");
    const alternatives = (a.periodSearchCandidates || [])
      .filter((candidate) => Math.abs(candidate.periodDays - a.periodDays) > a.periodDays * 1e-5)
      .slice(0, 3)
      .map((candidate) => number(candidate.periodDays, 5) + " d (" +
        candidate.events + "/" + candidate.observedOpportunities + " events)");
    if (alternatives.length) notes.push("Other refined period peaks: " + alternatives.join("; ") + ".");
  }
  if (state.metadata?.tessCut) {
    notes.push("TESSCut sector " + state.metadata.tessCut.sector + " at RA " +
      number(state.metadata.tessCut.ra, 5) + "°, Dec " + number(state.metadata.tessCut.dec, 5) +
      "° (" + state.metadata.tessCut.size + "×" + state.metadata.tessCut.size + " px cutout).");
  }
  if (state.metadata?.apertureMethod) {
    notes.push("Source aperture: " + state.metadata.apertureMethod + " (" +
      state.metadata.aperturePixelCount + " pixels).");
  }
  if (state.metadata?.backgroundMethod) {
    notes.push("Background: " + state.metadata.backgroundMethod + " (" +
      (state.metadata.backgroundPixelCount ?? 0) + " pixels).");
  }
  if (state.metadata?.wcsNote) notes.push(state.metadata.wcsNote);
  if (state.metadata?.timeUnit) notes.push("Time reference: " + state.metadata.timeUnit + ".");
  if (state.metadata?.timeSystem && state.metadata.timeSystem !== "UNKNOWN") {
    notes.push("Declared time system: " + state.metadata.timeSystem + ".");
  }
  if (state.metadata?.timeSystemWarning) notes.push("Time-system warning: " + state.metadata.timeSystemWarning);
  if (a?.rejectedQualityCount) notes.push(a.rejectedQualityCount.toLocaleString() + " flagged points excluded.");
  if (a?.eclipsingBinaryFlags?.length) {
    if (a.eclipsingBinaryFlags.includes("ODD_EVEN_DEPTH_MISMATCH")) {
      notes.push("Possible eclipsing-binary warning: odd/even transit depths differ by " +
        number(a.oddEvenDepthSigma, 1) + "σ.");
    }
    if (a.eclipsingBinaryFlags.includes("SECONDARY_ECLIPSE")) {
      notes.push("Possible eclipsing-binary warning: a secondary eclipse-like dip is present at half phase (" +
        number(a.secondaryDepth / Math.max(a.depthFraction, 1e-12), 2) + " of the primary depth).");
    }
  }
  if (a?.searchWasSampled) notes.push("Period search used a uniform " + a.searchPointCount.toLocaleString() + "-point sample.");
  if (a?.periodGridLimited) {
    notes.push("Coarse period grid was capped at " + a.periodTrialCount.toLocaleString() +
      " trials. " + a.refinedPeakCount + " separated peaks were refined using " +
      a.periodRefinementSteps + " frequency steps per peak; " +
      (a.periodRefinementGridLimited
        ? "the local refinement also reached its 120-step ceiling, so period coverage remains incomplete."
        : "local peak resolution met the requested duration/baseline frequency spacing, but unsampled peaks outside those refinements remain possible.") +
      " Candidate screening stays withheld until the global coarse grid is complete.");
  }
  if (a?.hasRepeatedTransit && (a.bootstrapExceedanceRate === null || a.bootstrapExceedanceRate === undefined)) {
    notes.push("Candidate screening withheld: the moving-block residual bootstrap was skipped or could not run; no low false-alarm rate is assumed.");
  }
  if (a?.bootstrapExceedanceRate !== null && a?.bootstrapExceedanceRate !== undefined) {
    const percent = (a.bootstrapExceedanceRate * 100).toFixed(1);
    const upperBound = Number.isFinite(a.bootstrapUpperBound95)
      ? (a.bootstrapUpperBound95 * 100).toFixed(1) + "%"
      : "unavailable";
    const blockDetail = (a.bootstrapBlockResults || []).map((item) =>
      item.blockLengthSamples + "-sample block (~" + number(item.approximateSpanDays, 3) +
      " d): " + item.exceedances + "/" + item.surrogates +
      " exceedances, upper bound " + number(item.familyWiseUpperBound95 * 100, 1) + "%"
    ).join(", ");
    notes.push("Moving-block residual bootstrap exceedance rate (not a formal false-alarm probability): conservative maximum " + percent +
      "%; 95% family-wise Wilson upper bound " + upperBound + " against a 5% screening threshold (" +
      blockDetail + "; " + a.bootstrapTotalSurrogates + " total surrogates). Blocks use sampled observations (stride " +
      a.bootstrapSampleStride + ") and include a scale tied to the longest searched period. This diagnostic cannot guarantee detection of long-lived stellar variability or non-stationary systematics.");
    if (!a.bootstrapIsResolved) {
      notes.push("Candidate screening withheld: only " + a.bootstrapSurrogatesPerBlock +
        "/" + a.bootstrapRequiredSurrogatesPerBlock + " required surrogates per block scale were run.");
    }
  }
  if (a) notes.push(a.hasRepeatedTransit
    ? "Repeated box-shaped dips were found. The BLS depth SNR is a ranking statistic; the moving-block residual bootstrap is a diagnostic, not a calibrated false-alarm probability."
    : a.eventCount === 1
      ? "One possible dip is visible. A single event cannot establish an orbital period."
      : "No robust repeated transit was identified.");
  $("result-detail").textContent = notes.join(" ");
  $("result-card").dataset.state = a ? (a.candidate ? "candidate" : "review") : "empty";
  drawLightCurve($("light-curve"), a ? a.points : [], state.mode);
  const folded = a?.periodDays ? foldLightCurve(a.points, a.periodDays, a.epoch) : [];
  drawPhaseCurve($("phase-curve"), folded);
  $("mode-raw").classList.toggle("active", state.mode === "raw");
  $("mode-normalized").classList.toggle("active", state.mode === "normalized");
  $("mode-raw").setAttribute("aria-pressed", String(state.mode === "raw"));
  $("mode-normalized").setAttribute("aria-pressed", String(state.mode === "normalized"));
  $("stellar-assumption").textContent = a ? "*Using assumed stellar radius " + number(a.stellarRadiusSolar, 2) + " R☉; radius assumes a simple central opaque-planet transit." : "*Requires an assumed stellar radius.";
}
async function analyze(points, fileName, metadata = null) {
  const stellarRadius = Number($("stellar-radius").value);
  const minPeriod = Number($("min-period").value);
  const maxPeriod = Number($("max-period").value);
  if (!(stellarRadius > 0) || !(minPeriod > 0) || !(maxPeriod > minPeriod)) {
    throw new Error("Check the stellar radius and period-search limits.");
  }
  state.points = points;
  state.fileName = fileName;
  state.metadata = metadata;
  state.analysis = null;
  const analysisId = ++state.analysisId;
  setStatus("Running weighted BLS search in a background worker…");
  try {
    const result = await runAnalysis(points, {
      stellarRadiusSolar: stellarRadius,
      minPeriodDays: minPeriod,
      maxPeriodDays: maxPeriod,
      excludeFlagged: $("exclude-flagged").checked,
      maxPeriodTrials: 6000,
      maxRefinementPeaks: 16,
      refinementSteps: 40,
      oversample: 5,
      bootstrapTrialsPerBlock: metadata?.benchmark ? 0 : 127,
      bootstrapSeed: 20261222
    });
    if (analysisId !== state.analysisId) return;
    state.analysis = result;
    state.mode = "normalized";
    render();
    setStatus("Analysed " + result.pointCount.toLocaleString() + " usable observations. " + result.status +
      (result.rejectedQualityCount ? " Excluded " + result.rejectedQualityCount + " non-zero QUALITY observations." : ""),
      result.candidate ? "success" : "warning");
  } catch (error) {
    if (analysisId === state.analysisId) setStatus(error.message || "Analysis failed.", "error");
    throw error;
  }
}
async function loadFile(file) {
  if (!file) return;
  const extension = file.name.split(".").pop().toLowerCase();
  const allowed = ["csv", "txt", "tsv", "dat", "fits", "fit"];
  if (!allowed.includes(extension)) return setStatus("Use CSV, TSV, TXT, DAT or uncompressed FITS files.", "error");
  if (file.size > MAX_IMPORT_BYTES) return setStatus("File exceeds the 100 MB browser-analysis limit.", "error");
  const loadId = beginDatasetLoad();
  setStatus("Reading " + file.name + "…");
  try {
    if (extension === "fits" || extension === "fit") {
      const buffer = await file.arrayBuffer();
      if (loadId !== state.loadId) return;
      const parsed = parseFitsLightCurve(buffer, { excludeFlagged: false, fileName: file.name });
      if (loadId !== state.loadId) return;
      await analyze(parsed.points, file.name, parsed.metadata);
      return;
    }
    const text = await file.text();
    if (loadId !== state.loadId) return;
    const points = parseLightCurve(text);
    if (loadId !== state.loadId) return;
    await analyze(points, file.name);
  } catch (error) {
    if (loadId === state.loadId && error.name !== "AbortError") {
      setStatus(error.message || "Could not read this dataset.", "error");
    }
  }
}
function makeDemo() {
  beginDatasetLoad();
  const points = [];
  const period = 3.4, epoch = 1.7, depth = 0.038, duration = 0.14;
  let seed = 42;
  for (let i = 0; i <= 1250; i += 1) {
    const time = i * 0.02;
    const phaseDistance = Math.abs((((time - epoch) / period + 0.5) % 1 + 1) % 1 - 0.5);
    const half = duration / period / 2;
    let transit = 0;
    if (phaseDistance < half) {
      const edge = Math.min(1, (half - phaseDistance) / (half * 0.18));
      transit = depth * edge;
    }
    const variability = 0.0013 * Math.sin(time * 0.7) + 0.0007 * Math.sin(time * 2.1);
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = ((seed / 4294967295) - 0.5) * 0.0016;
    points.push({ time, flux: 1 + variability + noise - transit, error: 0.0008, quality: 0 });
  }
  analyze(points, "LumenDip simulated demo (not NASA data)", { mission: "Synthetic test data", fluxColumn: "SIMULATED_FLUX" }).catch(() => {});
}
async function loadRealBenchmark(config) {
  const loadId = beginDatasetLoad();
  const button = $(config.buttonId);
  button.disabled = true;
  setStatus("Loading the bundled public " + config.target + " FITS benchmark…");
  try {
    $("stellar-radius").value = String(config.stellarRadiusSolar);
    $("min-period").value = String(config.minPeriodDays);
    $("max-period").value = String(config.maxPeriodDays);
    $("mast-target").value = config.catalogId;
    const fixtureUrl = new URL(config.fixturePath, import.meta.url);
    const response = await fetch(fixtureUrl, { credentials: "same-origin", cache: "no-cache" });
    if (loadId !== state.loadId) return;
    if (!response.ok) throw new Error("Could not load the bundled " + config.target + " benchmark (HTTP " + response.status + ").");
    const buffer = await response.arrayBuffer();
    if (loadId !== state.loadId) return;
    const parsed = parseFitsLightCurve(buffer, {
      excludeFlagged: false,
      fileName: config.productName
    });
    const metadata = {
      ...parsed.metadata,
      mission: "Kepler",
      target: config.target + " / " + config.catalogId,
      benchmark: true,
      benchmarkTarget: config.target,
      referencePeriodDays: config.referencePeriodDays,
      searchRangeDays: [config.minPeriodDays, config.maxPeriodDays],
      archive: "MAST public Kepler " + config.quarter
    };
    await analyze(parsed.points, config.displayName, metadata);
  } catch (error) {
    if (loadId === state.loadId && error.name !== "AbortError") {
      setStatus(error.message || "Could not load the " + config.target + " benchmark.", "error");
    }
  } finally {
    button.disabled = false;
  }
}
async function loadKepler10Benchmark() {
  await loadRealBenchmark({
    buttonId: "kepler-benchmark-button",
    fixturePath: "../tests/fixtures/kepler-10-q6.fits",
    target: "Kepler-10 b",
    catalogId: "KIC 11904151",
    productName: "kplr011904151-2010265121752_llc.fits",
    displayName: "Kepler-10 Q6 · public MAST PDCSAP FITS",
    quarter: "Q6",
    stellarRadiusSolar: 0.98,
    minPeriodDays: 0.75,
    maxPeriodDays: 0.95,
    referencePeriodDays: 0.83749070
  });
}
async function loadKepler8Benchmark() {
  await loadRealBenchmark({
    buttonId: "kepler8-benchmark-button",
    fixturePath: "../tests/fixtures/kepler-8-q1.fits",
    target: "Kepler-8 b",
    catalogId: "KIC 006922244",
    productName: "kplr006922244-2009166043257_llc.fits",
    displayName: "Kepler-8 Q1 · public MAST PDCSAP FITS",
    quarter: "Q1",
    stellarRadiusSolar: 1.05,
    minPeriodDays: 3.3,
    maxPeriodDays: 3.75,
    referencePeriodDays: 3.522498429
  });
}

function setTessCutStatus(message, kind = "info") {
  const node = $("tesscut-status");
  node.textContent = message;
  node.dataset.kind = kind;
}

function renderTessCutSectors(sectors) {
  const container = $("tesscut-sector-results");
  container.replaceChildren();
  const grouped = new Map();
  for (const item of sectors) {
    const group = grouped.get(item.sector) || {
      sector: item.sector,
      sectorName: item.sectorName,
      detectors: new Set()
    };
    group.detectors.add("Camera " + item.camera + " / CCD " + item.ccd);
    grouped.set(item.sector, group);
  }
  const values = [...grouped.values()].sort((a, b) => a.sector - b.sector);
  const heading = document.createElement("div");
  heading.className = "mast-result-note";
  heading.textContent = values.length + " TESS sector" + (values.length === 1 ? "" : "s") +
    " found across " + sectors.length + " camera/CCD coverage entries. Choose a sector to download its pixel cutout.";
  container.appendChild(heading);

  for (const item of values) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "mast-result-button tesscut-sector-button";
    const title = document.createElement("strong");
    title.textContent = item.sectorName;
    const detail = document.createElement("small");
    detail.textContent = [...item.detectors].join(" · ");
    button.append(title, detail);
    button.addEventListener("click", () => downloadTessCutSector(item.sector, button));
    container.appendChild(button);
  }
}

function renderTessCutProducts(products, sector) {
  const container = $("tesscut-product-results");
  container.replaceChildren();
  const heading = document.createElement("div");
  heading.className = "mast-result-note";
  const usableCount = products.filter((item) => item.parsed).length;
  heading.textContent = products.length + " FITS cutout product" + (products.length === 1 ? "" : "s") +
    " returned for Sector " + sector + "; " + usableCount + " passed local photometry parsing. Choose one product to analyze.";
  container.appendChild(heading);

  products.forEach((product, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "mast-result-button tesscut-product-button";
    button.disabled = !product.parsed;
    const title = document.createElement("strong");
    title.textContent = product.fileName;
    const detail = document.createElement("small");
    detail.textContent = product.parsed
      ? product.parsed.points.length.toLocaleString() + " cadences · " +
        product.parsed.metadata.cutoutWidth + "×" + product.parsed.metadata.cutoutHeight +
        " px · " + product.parsed.metadata.apertureMethod + " · " +
        product.parsed.metadata.aperturePixelCount + " source pixels · " +
        product.parsed.metadata.backgroundPixelCount + " background pixels"
      : "Could not parse: " + product.error;
    button.append(title, detail);
    if (product.parsed) {
      button.addEventListener("click", () => chooseTessCutProduct(index, button));
    }
    container.appendChild(button);
  });
}

async function searchTessCut() {
  const ra = Number($("tesscut-ra").value);
  const dec = Number($("tesscut-dec").value);
  if (!Number.isFinite(ra) || !Number.isFinite(dec)) {
    setTessCutStatus("Enter numeric right ascension and declination in degrees.", "error");
    return;
  }

  state.tessRequestId += 1;
  const requestId = state.tessRequestId;
  state.tessAbort?.abort();
  const controller = new AbortController();
  state.tessAbort = controller;
  state.tessSectors = [];
  state.tessProducts = [];
  $("tesscut-search").disabled = true;
  $("tesscut-sector-results").replaceChildren();
  $("tesscut-product-results").replaceChildren();
  setTessCutStatus("Searching the public MAST TESSCut sector index…");

  try {
    const sectors = await searchTessCutSectors(ra, dec, controller.signal, { timeoutMs: 30_000 });
    if (requestId !== state.tessRequestId || controller.signal.aborted) return;
    state.tessSectors = sectors;
    if (!sectors.length) {
      const note = document.createElement("div");
      note.className = "mast-result-note";
      note.textContent = "MAST reports no TESS observing sectors at these coordinates.";
      $("tesscut-sector-results").appendChild(note);
      setTessCutStatus("No TESS sectors found for these coordinates.", "warning");
    } else {
      renderTessCutSectors(sectors);
      setTessCutStatus("Found " + new Set(sectors.map((item) => item.sector)).size +
        " TESS sectors. Choose one to request a pixel cutout.", "success");
    }
  } catch (error) {
    if (requestId === state.tessRequestId && error.name !== "AbortError") {
      setTessCutStatus(error.message || "TESSCut sector search failed.", "error");
    }
  } finally {
    if (requestId === state.tessRequestId) {
      $("tesscut-search").disabled = false;
      if (state.tessAbort === controller) state.tessAbort = null;
    }
  }
}

async function downloadTessCutSector(sector, button) {
  const ra = Number($("tesscut-ra").value);
  const dec = Number($("tesscut-dec").value);
  const size = Number($("tesscut-size").value);
  const radius = Number($("tesscut-aperture-radius").value);
  const backgroundMode = $("tesscut-background-mode").value;

  if (!Number.isFinite(ra) || !Number.isFinite(dec)) {
    setTessCutStatus("Enter valid coordinates before downloading a cutout.", "error");
    return;
  }
  if (!Number.isFinite(radius) || radius < 0.5 || radius > 5) {
    setTessCutStatus("Source aperture radius must be between 0.5 and 5 pixels.", "error");
    return;
  }

  state.tessRequestId += 1;
  const requestId = state.tessRequestId;
  state.tessAbort?.abort();
  const controller = new AbortController();
  state.tessAbort = controller;
  state.tessProducts = [];
  const buttons = $("tesscut-sector-results").querySelectorAll("button");
  buttons.forEach((item) => { item.disabled = true; });
  button.classList.add("loading");
  $("tesscut-product-results").replaceChildren();
  setTessCutStatus("Downloading the Sector " + sector + " pixel cutout ZIP from MAST…");

  try {
    const cutout = await downloadTessCutCutout(ra, dec, sector, controller.signal, {
      size,
      timeoutMs: 90_000,
      maxBytes: MAX_IMPORT_BYTES
    });
    if (requestId !== state.tessRequestId || controller.signal.aborted) return;

    const products = cutout.files.map((file) => {
      try {
        const parsed = parseTessCutLightCurve(file.buffer, {
          targetCoordinates: { ra: cutout.ra, dec: cutout.dec },
          apertureMode: "wcs",
          apertureRadiusPixels: radius,
          backgroundMode,
          excludeFlagged: false,
          fileName: file.name
        });
        parsed.metadata.tessCut = {
          ra: cutout.ra,
          dec: cutout.dec,
          sector: cutout.sector,
          size: cutout.size
        };
        parsed.metadata.archive = "MAST TESSCut";
        parsed.metadata.target = parsed.metadata.object;
        return { fileName: file.name, parsed, error: null };
      } catch (error) {
        return { fileName: file.name, parsed: null, error: error.message || "Unknown FITS parsing error." };
      }
    });

    if (requestId !== state.tessRequestId || controller.signal.aborted) return;
    state.tessProducts = products;
    renderTessCutProducts(products, sector);
    const usableCount = products.filter((item) => item.parsed).length;
    if (!usableCount) {
      setTessCutStatus("The archive returned " + products.length +
        " FITS file(s), but none could be converted into a usable light curve. Check the cutout size, target coordinates and background settings.", "error");
    } else {
      setTessCutStatus(usableCount + " FITS product(s) parsed locally. Choose the camera/CCD product you want to analyze.", "success");
    }
  } catch (error) {
    if (requestId === state.tessRequestId && error.name !== "AbortError") {
      setTessCutStatus(error.message || "Could not download the TESSCut FITS archive.", "error");
    }
  } finally {
    if (requestId === state.tessRequestId) {
      buttons.forEach((item) => { item.disabled = false; });
      button.classList.remove("loading");
      if (state.tessAbort === controller) state.tessAbort = null;
    }
  }
}

async function chooseTessCutProduct(index, button) {
  const product = state.tessProducts[index];
  if (!product?.parsed) return;
  const loadId = beginDatasetLoad("Superseded by another dataset request.");
  const buttons = $("tesscut-product-results").querySelectorAll("button");
  buttons.forEach((item) => { item.disabled = true; });
  button.classList.add("loading");
  setStatus("Running transit search on the selected TESS pixel cutout…");
  setTessCutStatus("Analyzing " + product.fileName + " in the local worker…");
  try {
    await analyze(
      product.parsed.points,
      "TESS Sector " + product.parsed.metadata.sector + " · " + product.fileName,
      product.parsed.metadata
    );
    if (loadId === state.loadId) {
      setTessCutStatus("Loaded " + product.fileName + " into the analysis workspace.", "success");
    }
  } catch (error) {
    if (loadId === state.loadId && error.name !== "AbortError") {
      setTessCutStatus(error.message || "TESSCut analysis failed.", "error");
    }
  } finally {
    buttons.forEach((item) => { item.disabled = false; });
    button.classList.remove("loading");
  }
}

function renderMastResults(observations) {
  const container = $("mast-results");
  container.replaceChildren();
  const heading = document.createElement("div");
  heading.className = "mast-result-note";
  heading.textContent = observations.length + " MAST light-curve observations found. Select a product to download its FITS data.";
  container.appendChild(heading);
  for (const observation of observations) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "mast-result-button";
    const title = document.createElement("strong");
    title.textContent = (observation.obs_collection || "MAST") + " · " + (observation.target_name || observation.obs_id || observation.obsid);
    const detail = document.createElement("small");
    detail.textContent = [observation.obs_id || "Observation " + observation.obsid,
      Number.isFinite(Number(observation.t_min)) ? "start " + number(Number(observation.t_min), 2) : "",
      Number.isFinite(Number(observation.t_max)) ? "end " + number(Number(observation.t_max), 2) : ""].filter(Boolean).join(" · ");
    button.append(title, detail);
    button.addEventListener("click", () => chooseMastObservation(observation, button));
    container.appendChild(button);
  }
}
function renderArchiveReference(reference, gaia = null, gaiaError = null) {
  const card = $("archive-reference");
  const content = $("archive-reference-content");
  content.replaceChildren();
  const hasReference = Boolean(reference?.rows?.length || reference?.aliases);
  if (!hasReference && !gaia && !gaiaError) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  if (hasReference) {
    const label = document.createElement("div");
    label.className = "mast-result-note";
    label.textContent = reference.label || "NASA Exoplanet Archive cross-check";
    content.appendChild(label);
  }

  if (reference?.aliases) {
    const alias = reference.aliases;
    const summary = document.createElement("div");
    summary.className = "mast-result-note";
    const hostAliases = (alias.hostAliases || []).slice(0, 5).join(", ");
    const planetNames = (alias.planets || []).map((planet) => planet.name).slice(0, 5).join(", ");
    summary.textContent = "Resolved " + alias.requestedName + " → " + alias.resolvedName +
      (hostAliases ? ". Host catalog IDs: " + hostAliases : "") +
      (planetNames ? ". System planets: " + planetNames : "") + ".";
    content.appendChild(summary);
  }

  for (const row of (reference?.rows || []).slice(0, 8)) {
    const entry = document.createElement("div");
    entry.className = "reference-result";
    const isKepler = row.kepoi_name !== undefined;
    const isToi = row.toi !== undefined;
    const isPlanetarySystem = row.pl_name !== undefined;
    const title = document.createElement("strong");
    const name = isPlanetarySystem
      ? row.pl_name
      : isKepler
        ? row.kepoi_name
        : isToi
          ? "TOI " + row.toi
          : "Archive entry";
    const classification = row.koi_disposition || row.tfopwg_disp ||
      row.discoverymethod || "Disposition unavailable";
    title.textContent = name + " · " + classification;
    const detail = document.createElement("small");
    if (isKepler) {
      detail.textContent = [
        row.koi_period ? "period " + number(Number(row.koi_period), 5) + " d" : "",
        row.koi_duration ? "duration " + number(Number(row.koi_duration), 2) + " h" : "",
        row.koi_depth ? "depth " + number(Number(row.koi_depth), 0) + " ppm" : "",
        row.koi_prad ? "radius " + number(Number(row.koi_prad), 2) + " R⊕" : ""
      ].filter(Boolean).join(" · ") || "No numeric transit parameters supplied.";
    } else if (isToi) {
      detail.textContent = [
        row.pl_orbper ? "period " + number(Number(row.pl_orbper), 5) + " d" : "",
        row.pl_trandurh ? "duration " + number(Number(row.pl_trandurh), 2) + " h" : "",
        row.pl_trandep ? "depth " + number(Number(row.pl_trandep), 0) + " ppm" : "",
        row.pl_rade ? "radius " + number(Number(row.pl_rade), 2) + " R⊕" : "",
        row.st_rad ? "star " + number(Number(row.st_rad), 2) + " R☉" : ""
      ].filter(Boolean).join(" · ") || "No numeric transit parameters supplied.";
    } else if (isPlanetarySystem) {
      detail.textContent = [
        row.hostname ? "host " + row.hostname : "",
        row.pl_orbper ? "period " + number(Number(row.pl_orbper), 5) + " d" : "",
        row.pl_trandur ? "duration " + number(Number(row.pl_trandur), 2) + " h" : "",
        row.pl_trandep ? "depth " + number(Number(row.pl_trandep) * 10000, 0) + " ppm" : "",
        row.pl_rade ? "radius " + number(Number(row.pl_rade), 2) + " R⊕" : "",
        row.st_rad ? "star " + number(Number(row.st_rad), 2) + " R☉" : "",
        row.st_teff ? "temperature " + number(Number(row.st_teff), 0) + " K" : ""
      ].filter(Boolean).join(" · ") || "No numeric planetary parameters supplied.";
    } else {
      detail.textContent = "No additional parameter values supplied.";
    }
    entry.append(title, detail);
    content.appendChild(entry);
  }

  if (gaia || gaiaError) {
    const label = document.createElement("div");
    label.className = "mast-result-note";
    label.textContent = gaiaError
      ? "Gaia DR3 lookup unavailable: " + gaiaError
      : (gaia.label || "Gaia DR3 stellar cross-match");
    content.appendChild(label);
    if (gaia && !gaia.rows?.length) {
      const note = document.createElement("div");
      note.className = "mast-result-note";
      note.textContent = "No Gaia DR3 source was returned within " + gaia.queryRadiusArcsec + " arcseconds of the MAST observation coordinates.";
      content.appendChild(note);
    }
    for (const row of (gaia?.rows || []).slice(0, 5)) {
      const entry = document.createElement("div");
      entry.className = "reference-result";
      const title = document.createElement("strong");
      const separation = row.separation_arcsec === null || row.separation_arcsec === undefined ||
        row.separation_arcsec === "" ? NaN : Number(row.separation_arcsec);
      const sourceId = row.source_id === null || row.source_id === undefined || row.source_id === ""
        ? "source ID unavailable"
        : String(row.source_id);
      title.textContent = "Gaia DR3 " + sourceId +
        (Number.isFinite(separation) ? " · " + number(separation, 2) + "″ from target" : "");
      const detail = document.createElement("small");
      const available = (value) => value !== null && value !== undefined &&
        value !== "" && Number.isFinite(Number(value));
      detail.textContent = [
        available(row.parallax) ? "parallax " + number(Number(row.parallax), 3) + " mas" : "",
        available(row.parallax_error) ? "parallax error " + number(Number(row.parallax_error), 3) + " mas" : "",
        available(row.pmra) ? "PM RA " + number(Number(row.pmra), 2) + " mas/yr" : "",
        available(row.pmdec) ? "PM Dec " + number(Number(row.pmdec), 2) + " mas/yr" : "",
        available(row.phot_g_mean_mag) ? "G " + number(Number(row.phot_g_mean_mag), 2) + " mag" : "",
        row.phot_variable_flag ? "variability " + row.phot_variable_flag : ""
      ].filter(Boolean).join(" · ") || "Gaia DR3 source matched; this catalog row has no additional displayed astrometric values.";
      entry.append(title, detail);
      content.appendChild(entry);
    }
  }
}
async function chooseMastObservation(observation, button) {
  const loadId = beginDatasetLoad("Superseded by another dataset request.");
  const importAbort = new AbortController();
  state.importAbort = importAbort;
  const buttons = $("mast-results").querySelectorAll("button");
  buttons.forEach((item) => { item.disabled = true; });
  button.classList.add("loading");
  setStatus("Looking up FITS light-curve products in MAST…");
  try {
    const products = await getMastLightCurveProducts(observation, importAbort.signal);
    const product = products[0];
    setStatus("Downloading " + product.productFilename + " from MAST…");
    const buffer = await downloadMastProduct(product, importAbort.signal);
    const parsed = parseFitsLightCurve(buffer, { excludeFlagged: false, fileName: product.productFilename });
    const metadata = { ...parsed.metadata, mission: observation.obs_collection || parsed.metadata.mission, target: observation.target_name, archive: "MAST" };
    await analyze(parsed.points, product.productFilename, metadata);
  } catch (error) {
    if (loadId === state.loadId && error.name !== "AbortError") {
      setStatus(error.message || "Could not import the selected MAST observation.", "error");
    }
  } finally {
    buttons.forEach((item) => { item.disabled = false; });
    button.classList.remove("loading");
    if (state.importAbort === importAbort) state.importAbort = null;
  }
}
async function searchNASA() {
  const target = $("mast-target").value.trim();
  if (!target) return setStatus("Enter a target name, KIC ID or TIC ID first.", "warning");
  const searchId = ++state.searchId;
  state.mastAbort?.abort();
  state.importAbort?.abort();
  state.importAbort = null;
  state.mastAbort = new AbortController();
  const searchSignal = state.mastAbort.signal;
  $("mast-results").replaceChildren();
  state.mastCoordinates = null;
  $("tesscut-use-mast-coordinates").disabled = true;
  $("tesscut-coordinate-source").textContent = "Enter coordinates manually or use a coordinate match from this MAST search.";
  $("archive-reference").hidden = true;
  const mission = $("mast-mission").value;
  const note = document.createElement("div");
  note.className = "mast-result-loading";
  note.textContent = "Searching MAST, the NASA Exoplanet Archive and Gaia DR3…";
  $("mast-results").appendChild(note);
  const [initialMastResult, referenceResult] = await Promise.allSettled([
    searchMastLightCurves(target, mission, searchSignal),
    searchExoplanetArchive(target, searchSignal)
  ]);
  let mastResult = initialMastResult;
  if (
    mastResult.status === "rejected" &&
    /no kepler, k2 or tess light-curve observations matched/i.test(mastResult.reason?.message || "") &&
    referenceResult.status === "fulfilled"
  ) {
    const hostCatalogIds = (referenceResult.value.aliases?.hostAliases || [])
      .map(String)
      .filter((alias) => /^(?:KIC|TIC)\s*\d{5,14}$/i.test(alias))
      .slice(0, 2);
    for (const alias of hostCatalogIds) {
      if (searchSignal.aborted) break;
      const retry = await Promise.allSettled([
        searchMastLightCurves(alias, mission, searchSignal)
      ]);
      if (retry[0].status === "fulfilled") {
        mastResult = retry[0];
        break;
      }
    }
  }
  if (searchId !== state.searchId || searchSignal.aborted) return;

  let gaiaResult = null;
  let gaiaError = null;
  if (mastResult.status === "fulfilled") {
    renderMastResults(mastResult.value);
    setStatus("MAST returned " + mastResult.value.length + " possible observations. Select one to import FITS data.", "success");
    const coordinateObservation = mastResult.value.find((observation) => {
      const ra = observation?.s_ra;
      const dec = observation?.s_dec;
      return ra !== null && ra !== undefined && String(ra).trim() !== "" &&
        dec !== null && dec !== undefined && String(dec).trim() !== "" &&
        Number.isFinite(Number(ra)) && Number.isFinite(Number(dec));
    });
    if (coordinateObservation) {
      state.mastCoordinates = {
        ra: Number(coordinateObservation.s_ra),
        dec: Number(coordinateObservation.s_dec),
        target: coordinateObservation.target_name || target
      };
      $("tesscut-use-mast-coordinates").disabled = false;
      $("tesscut-coordinate-source").textContent =
        "Coordinates available from " + state.mastCoordinates.target + ". Use them to search TESS pixel coverage.";
      const settled = await Promise.allSettled([
        searchGaiaDR3(
          coordinateObservation.s_ra,
          coordinateObservation.s_dec,
          searchSignal
        )
      ]);
      if (settled[0].status === "fulfilled") gaiaResult = settled[0].value;
      else if (settled[0].reason?.name !== "AbortError") {
        gaiaError = settled[0].reason?.message || "The public catalog request failed.";
      }
    } else {
      gaiaError = "MAST did not provide usable sky coordinates for the matching observations.";
    }
  } else {
    $("mast-results").replaceChildren();
    const error = document.createElement("div");
    error.className = "mast-result-note";
    error.textContent = mastResult.reason?.message || "MAST search failed. You can still upload a FITS or CSV file manually.";
    $("mast-results").appendChild(error);
    setStatus(error.textContent, "error");
  }

  if (searchId !== state.searchId || searchSignal.aborted) return;
  const archive = referenceResult.status === "fulfilled" ? referenceResult.value : null;
  renderArchiveReference(archive, gaiaResult, gaiaError);
}
function wire() {
  $("file-input").addEventListener("change", (event) => loadFile(event.target.files[0]));
  const drop = $("drop-zone");
  for (const eventName of ["dragenter", "dragover"]) drop.addEventListener(eventName, (event) => {
    event.preventDefault(); drop.classList.add("dragging");
  });
  for (const eventName of ["dragleave", "drop"]) drop.addEventListener(eventName, (event) => {
    event.preventDefault(); drop.classList.remove("dragging");
  });
  drop.addEventListener("drop", (event) => loadFile(event.dataTransfer.files[0]));
  $("demo-button").addEventListener("click", makeDemo);
  $("kepler-benchmark-button").addEventListener("click", loadKepler10Benchmark);
  $("kepler8-benchmark-button").addEventListener("click", loadKepler8Benchmark);
  $("mast-search").addEventListener("click", searchNASA);
  $("mast-target").addEventListener("keydown", (event) => { if (event.key === "Enter") searchNASA(); });
  $("tesscut-use-mast-coordinates").addEventListener("click", () => {
    if (!state.mastCoordinates) return;
    $("tesscut-ra").value = state.mastCoordinates.ra.toFixed(6);
    $("tesscut-dec").value = state.mastCoordinates.dec.toFixed(6);
    $("tesscut-coordinate-source").textContent =
      "Using MAST coordinates for " + state.mastCoordinates.target +
      " (RA " + state.mastCoordinates.ra.toFixed(6) + "°, Dec " +
      state.mastCoordinates.dec.toFixed(6) + "°).";
    setTessCutStatus("MAST coordinates copied. Search for TESS sectors when ready.", "success");
  });
  $("tesscut-search").addEventListener("click", searchTessCut);
  $("tesscut-ra").addEventListener("keydown", (event) => { if (event.key === "Enter") searchTessCut(); });
  $("tesscut-dec").addEventListener("keydown", (event) => { if (event.key === "Enter") searchTessCut(); });
  $("mode-raw").addEventListener("click", () => { state.mode = "raw"; render(); });
  $("mode-normalized").addEventListener("click", () => { state.mode = "normalized"; render(); });
  $("exclude-flagged").addEventListener("change", () => {
    if (state.points.length) analyze(state.points, state.fileName, state.metadata).catch(() => {});
  });
  $("reanalyze-button").addEventListener("click", () => {
    if (!state.points.length) return setStatus("Load a dataset before re-running the analysis.", "warning");
    analyze(state.points, state.fileName, state.metadata).catch(() => {});
  });
  $("file-input").addEventListener("click", (event) => { event.target.value = ""; });
  window.addEventListener("resize", () => { if (state.analysis) render(); });
}
wire();
render();
