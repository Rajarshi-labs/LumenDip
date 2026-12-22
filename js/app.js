import { parseLightCurve } from "./parser.js";
import { analyzeLightCurve, foldLightCurve } from "./analysis.js";
import { drawLightCurve, drawPhaseCurve } from "./chart.js";

const $ = (id) => document.getElementById(id);
const state = { points: [], analysis: null, mode: "raw", fileName: "No dataset loaded" };
const number = (value, digits = 2) => Number.isFinite(value) ? value.toFixed(digits) : "—";
function setStatus(message, kind = "info") {
  const node = $("status");
  node.textContent = message;
  node.dataset.kind = kind;
}
function render() {
  const a = state.analysis;
  $("dataset-name").textContent = state.fileName;
  $("point-count").textContent = a ? a.pointCount.toLocaleString() : "—";
  $("baseline").textContent = a ? number(a.baselineFlux, 6) : "—";
  $("depth").textContent = a ? number(a.depthPpm, 0) + " ppm" : "—";
  $("snr").textContent = a ? number(a.snr, 1) + "σ" : "—";
  $("period").textContent = a?.periodDays ? number(a.periodDays, 4) + " d" : "Not constrained";
  $("duration").textContent = a?.durationHours ? number(a.durationHours, 2) + " h" : "—";
  $("radius").textContent = a?.radiusEarth ? number(a.radiusEarth, 2) + " R⊕*" : "—";
  $("events").textContent = a ? String(a.eventCount) : "—";
  $("result-title").textContent = a ? a.status : "Waiting for observations";
  $("result-detail").textContent = a
    ? ((a.searchWasSampled ? "Period search used " + a.searchPointCount.toLocaleString() + " evenly spaced observations for browser performance. " : "") + (a.candidate
      ? "The periodic box-search signal passes a 7.1σ screening heuristic. This is a candidate, not a confirmed planet."
      : a.hasRepeatedTransit
        ? "A repeating dip was found, but its signal-to-noise is below the screening threshold. Inspect the data and observing window."
        : a.eventCount === 1
          ? "One possible dip is visible. A single event cannot establish an orbital period; more observations are required."
          : "No robust repeated transit was identified in this dataset."))
    : "Load a time/flux dataset to calculate transit metrics.";
  $("result-card").dataset.state = a ? (a.candidate ? "candidate" : "review") : "empty";
  drawLightCurve($("light-curve"), a ? a.points : [], state.mode);
  const folded = a?.periodDays ? foldLightCurve(a.points, a.periodDays, a.epoch) : [];
  drawPhaseCurve($("phase-curve"), folded);
  $("mode-raw").classList.toggle("active", state.mode === "raw");
  $("mode-normalized").classList.toggle("active", state.mode === "normalized");
  $("mode-raw").setAttribute("aria-pressed", String(state.mode === "raw"));
  $("mode-normalized").setAttribute("aria-pressed", String(state.mode === "normalized"));
  $("stellar-assumption").textContent = a ? " *Using assumed stellar radius " + number(a.stellarRadiusSolar, 2) + " R☉." : " *Requires an assumed stellar radius.";
}
function analyze(points, fileName) {
  const stellarRadius = Number($("stellar-radius").value);
  const minPeriod = Number($("min-period").value);
  const maxPeriod = Number($("max-period").value);
  if (!(stellarRadius > 0) || !(minPeriod > 0) || !(maxPeriod > minPeriod)) {
    throw new Error("Check the stellar radius and period-search limits.");
  }
  state.points = points;
  state.analysis = analyzeLightCurve(points, { stellarRadiusSolar: stellarRadius, minPeriodDays: minPeriod, maxPeriodDays: maxPeriod });
  state.fileName = fileName;
  state.mode = "normalized";
  render();
  const a = state.analysis;
  setStatus("Analysed " + a.pointCount.toLocaleString() + " observations. " + a.status + ".", a.candidate ? "success" : "warning");
}
async function loadFile(file) {
  if (!file) return;
  const ext = file.name.split(".").pop().toLowerCase();
  if (!["csv", "txt", "tsv", "dat"].includes(ext)) {
    setStatus("Use a CSV, TSV, DAT or TXT photometry file.", "error");
    return;
  }
  if (file.size > 20 * 1024 * 1024) {
    setStatus("File exceeds the 20 MB browser-analysis limit.", "error");
    return;
  }
  setStatus("Reading " + file.name + "…");
  try {
    const text = await file.text();
    const points = parseLightCurve(text);
    analyze(points, file.name);
  } catch (error) {
    setStatus(error.message || "Could not read this dataset.", "error");
  }
}
function makeDemo() {
  const points = [];
  const period = 3.4, epoch = 1.7, depth = 0.038, duration = 0.14;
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
    const noise = (Math.random() - 0.5) * 0.0016;
    points.push({ time, flux: 1 + variability + noise - transit, error: 0.0008 });
  }
  analyze(points, "LumenDip simulated demo (not NASA data)");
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
  $("mode-raw").addEventListener("click", () => { state.mode = "raw"; render(); });
  $("mode-normalized").addEventListener("click", () => { state.mode = "normalized"; render(); });
  $("reanalyze-button").addEventListener("click", () => {
    if (!state.points.length) return setStatus("Load a dataset before re-running the analysis.", "warning");
    try { analyze(state.points, state.fileName); } catch (error) { setStatus(error.message, "error"); }
  });
  $("file-input").addEventListener("click", (event) => { event.target.value = ""; });
  window.addEventListener("resize", () => { if (state.analysis) render(); });
}
wire();
render();
