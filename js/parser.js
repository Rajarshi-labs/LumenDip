// CSV/TSV/TXT/DAT photometry parser with NASA-style metadata columns.
import { MAX_IMPORT_BYTES, resolveLightCurvePointLimit } from "./limits.js";

function inferTimeOffsetDays(header) {
  const normalized = String(header || "").toLowerCase().replace(/[()[\]]/g, "_");
  if (/(^|_)btjd(?:_|$)/.test(normalized)) return 2457000;
  if (/(^|_)bkjd(?:_|$)/.test(normalized)) return 2454833;
  if (/(^|_)mjd(?:_|$)/.test(normalized)) return 2400000.5;

  // Support explicit labels such as "BJD - 2457000" and "JD - 2400000.5".
  const descriptiveOffset = normalized.match(/(?:^|_)(?:bjd|jd)_(\d+(?:\.\d+)?)(?=_|,|$)/);
  return descriptiveOffset ? Number(descriptiveOffset[1]) : 0;
}
export function parseLightCurve(input, options = {}) {
  if (typeof input !== "string" || !input.trim()) throw new Error("The selected file is empty.");
  if (input.length > MAX_IMPORT_BYTES) throw new Error("Text light-curve input exceeds the 100 MB import limit.");
  const maxPoints = resolveLightCurvePointLimit(options.maxPoints);
  let rawLineCount = 1;
  for (let index = 0; index < input.length; index += 1) {
    if (input.charCodeAt(index) === 10 && ++rawLineCount > maxPoints + 10000) {
      throw new Error("Text light-curve input exceeds the configured row limit of " + maxPoints.toLocaleString() + ".");
    }
  }
  const lines = input.replace(/^\uFEFF/, "").split(/\r?\n/);
  const rows = lines.map((line) => line.trim()).filter((line) => line && !line.startsWith("#") && !line.startsWith("//"));
  if (rows.length < 10) throw new Error("At least 10 usable time/flux rows are required.");

  const delimiter = rows[0].includes(",") ? "," : rows[0].includes("\t") ? "\t" : rows[0].includes(";") ? ";" : "whitespace";
  const split = (line) => delimiter === "whitespace" ? line.trim().split(/\s+/) : line.split(delimiter).map((value) => value.trim().replace(/^["']|["']$/g, ""));
  const first = split(rows[0]);
  const numeric = (value) => value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value));
  const normalizeHeader = (value) => String(value || "").toLowerCase().replace(/[\s-]+/g, "_");

  const hasExplicitTimeColumn = Number.isInteger(options.timeColumn);
  const hasExplicitFluxColumn = Number.isInteger(options.fluxColumn);
  const hasExplicitErrorColumn = Number.isInteger(options.errorColumn);
  const hasExplicitQualityColumn = Number.isInteger(options.qualityColumn);
  let timeIndex = hasExplicitTimeColumn ? options.timeColumn : 0;
  let fluxIndex = hasExplicitFluxColumn ? options.fluxColumn : 1;
  let errorIndex = hasExplicitErrorColumn ? options.errorColumn : -1;
  let qualityIndex = hasExplicitQualityColumn ? options.qualityColumn : -1;
  let start = 0;
  let timeOffsetDays = null;
  if (options.timeOffsetDays !== undefined && options.timeOffsetDays !== null) {
    timeOffsetDays = Number(options.timeOffsetDays);
    if (!Number.isFinite(timeOffsetDays)) {
      throw new RangeError("The configured text time offset must be a finite number of days.");
    }
  }
  if (!numeric(first[timeIndex]) || !numeric(first[fluxIndex])) {
    const headers = first.map(normalizeHeader);
    const findPriority = (aliases) => {
      for (const alias of aliases) {
        const index = headers.indexOf(alias);
        if (index >= 0) return index;
      }
      return -1;
    };
    const isTimeMetadata = (header) =>
      /^(timedel|timepixr|timecorr|timeunit|timesys|timeref|timezero|timebary|barycorr)$/.test(header);
    const isUncertaintyColumn = (header) =>
      /(?:^|_)(?:err|error|uncertainty|sigma)(?:_|$)/.test(header) ||
      /^(?:pdcsap_flux|sap_flux|flux)_(?:err|error)$/.test(header);
    const timeAliases = [
      "time", "bjd_tdb", "btjd_tdb", "mjd_utc", "mjd_tdb",
      "time_bjd", "time_btjd", "time_mjd", "time_bkjd",
      "bjd", "btjd", "bkjd", "jd", "mjd", "t"
    ];
    const fluxAliases = [
      "pdcsap_flux", "sap_flux", "relative_flux", "flux",
      "brightness", "relative_intensity"
    ];
    const errorAliases = [
      "pdcsap_flux_err", "sap_flux_err", "flux_err",
      "flux_error", "uncertainty", "sigma"
    ];
    const qualityAliases = ["quality", "sap_quality", "quality_flag", "data_quality"];

    const timeMatch = findPriority(timeAliases) >= 0
      ? findPriority(timeAliases)
      : headers.findIndex((header) =>
          !isTimeMetadata(header) &&
          (header.includes("time") || /^(?:bjd|btjd|bkjd|jd|mjd)(?:_|$)/.test(header)));
    const exactFluxMatch = findPriority(fluxAliases);
    const fluxMatch = exactFluxMatch >= 0
      ? exactFluxMatch
      : headers.findIndex((header) =>
          !isUncertaintyColumn(header) &&
          /(^|_)(?:pdcsap_flux|sap_flux|relative_flux|flux|brightness|relative_intensity)($|_)/.test(header));
    const errorMatch = findPriority(errorAliases) >= 0
      ? findPriority(errorAliases)
      : headers.findIndex((header) => isUncertaintyColumn(header));
    const qualityMatch = findPriority(qualityAliases);

    if (!hasExplicitTimeColumn && timeMatch >= 0) timeIndex = timeMatch;
    if (!hasExplicitFluxColumn && fluxMatch >= 0) fluxIndex = fluxMatch;
    if (!hasExplicitErrorColumn && errorMatch >= 0) errorIndex = errorMatch;
    if (!hasExplicitQualityColumn && qualityMatch >= 0) qualityIndex = qualityMatch;
    if (timeOffsetDays === null) timeOffsetDays = inferTimeOffsetDays(headers[timeIndex]);

    const isReservedNonFluxColumn = (header) =>
      isUncertaintyColumn(header) || isTimeMetadata(header) ||
      /^(?:quality|sap_quality|quality_flag|data_quality)$/.test(header) ||
      timeAliases.includes(header);
    if (!hasExplicitFluxColumn && fluxMatch < 0 &&
        isReservedNonFluxColumn(headers[fluxIndex] || "")) {
      throw new Error("Could not identify a flux column; time, quality and uncertainty/error columns cannot be used as the measured flux.");
    }
    if (!hasExplicitTimeColumn && isTimeMetadata(headers[timeIndex] || "")) {
      throw new Error("Could not identify an observation time column; TIMEDEL/TIMECORR metadata is not a timestamp.");
    }
    start = 1;
  }

  if (timeIndex === fluxIndex || timeIndex < 0 || fluxIndex < 0 ||
      timeIndex >= first.length || fluxIndex >= first.length ||
      (errorIndex >= first.length) || (qualityIndex >= first.length)) {
    throw new Error("The selected time, flux, error and quality columns must be valid columns in the input.");
  }
  const points = [];
  for (let row = start; row < rows.length; row += 1) {
    const cells = split(rows[row]);
    const rawTime = cells[timeIndex]?.trim();
    const rawFlux = cells[fluxIndex]?.trim();
    if (!rawTime || !rawFlux) continue;
    const rawTimeValue = Number(rawTime);
    const time = rawTimeValue + (timeOffsetDays ?? 0);
    const flux = Number(rawFlux);
    if (!Number.isFinite(rawTimeValue) || !Number.isFinite(time) ||
        !Number.isFinite(flux) || flux === 0) continue;
    const rawError = errorIndex >= 0 ? cells[errorIndex]?.trim() : "";
    let error = rawError ? Number(rawError) : null;
    if (!Number.isFinite(error) || error <= 0) error = null;
    const rawQuality = qualityIndex >= 0 ? cells[qualityIndex]?.trim() : "";
    const quality = rawQuality && Number.isFinite(Number(rawQuality)) ? Number(rawQuality) : null;
    if (points.length >= maxPoints) {
      throw new Error("Text light-curve input exceeds the configured point limit of " + maxPoints.toLocaleString() + ".");
    }
    points.push({ time, flux, error, quality });
  }

  if (points.length < 10) throw new Error("Could not find at least 10 valid numeric time/flux rows. Check the column names and file format.");
  points.sort((a, b) => a.time - b.time);
  return points;
}
