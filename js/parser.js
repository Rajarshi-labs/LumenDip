// CSV/TSV/TXT/DAT photometry parser with NASA-style metadata columns.
export function parseLightCurve(input, options = {}) {
  if (typeof input !== "string" || !input.trim()) throw new Error("The selected file is empty.");
  const lines = input.replace(/^\uFEFF/, "").split(/\r?\n/);
  const rows = lines.map((line) => line.trim()).filter((line) => line && !line.startsWith("#") && !line.startsWith("//"));
  if (rows.length < 10) throw new Error("At least 10 usable time/flux rows are required.");

  const delimiter = rows[0].includes(",") ? "," : rows[0].includes("\t") ? "\t" : rows[0].includes(";") ? ";" : "whitespace";
  const split = (line) => delimiter === "whitespace" ? line.trim().split(/\s+/) : line.split(delimiter).map((value) => value.trim().replace(/^["']|["']$/g, ""));
  const first = split(rows[0]);
  const numeric = (value) => value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value));
  const normalizeHeader = (value) => String(value || "").toLowerCase().replace(/[\s-]+/g, "_");

  let timeIndex = Number.isInteger(options.timeColumn) ? options.timeColumn : 0;
  let fluxIndex = Number.isInteger(options.fluxColumn) ? options.fluxColumn : 1;
  let errorIndex = Number.isInteger(options.errorColumn) ? options.errorColumn : -1;
  let qualityIndex = Number.isInteger(options.qualityColumn) ? options.qualityColumn : -1;
  let start = 0;
  if (!numeric(first[timeIndex]) || !numeric(first[fluxIndex])) {
    const headers = first.map(normalizeHeader);
    const timeMatch = headers.findIndex((header) => /^(time|t|bjd|jd|btjd|time_bjd|time_btjd)$/.test(header) || header.includes("time"));
    const fluxMatch = headers.findIndex((header) => /(^|_)(pdcsap_flux|sap_flux|relative_flux|flux|brightness|relative_intensity)($|_)/.test(header));
    const errorMatch = headers.findIndex((header) => /flux_err|flux_error|uncertainty|sigma/.test(header));
    const qualityMatch = headers.findIndex((header) => /^(quality|sap_quality|quality_flag|data_quality)$/.test(header));
    if (timeMatch >= 0) timeIndex = timeMatch;
    if (fluxMatch >= 0) fluxIndex = fluxMatch;
    if (errorMatch >= 0) errorIndex = errorMatch;
    if (qualityMatch >= 0) qualityIndex = qualityMatch;
    start = 1;
  }

  if (timeIndex === fluxIndex || timeIndex < 0 || fluxIndex < 0) {
    throw new Error("The time and flux columns must be different valid columns.");
  }
  const points = [];
  for (let row = start; row < rows.length; row += 1) {
    const cells = split(rows[row]);
    const time = Number(cells[timeIndex]);
    const flux = Number(cells[fluxIndex]);
    if (!Number.isFinite(time) || !Number.isFinite(flux) || flux === 0) continue;
    let error = errorIndex >= 0 ? Number(cells[errorIndex]) : null;
    if (!Number.isFinite(error) || error <= 0) error = null;
    const quality = qualityIndex >= 0 && Number.isFinite(Number(cells[qualityIndex])) ? Number(cells[qualityIndex]) : null;
    points.push({ time, flux, error, quality });
  }

  if (points.length < 10) throw new Error("Could not find at least 10 valid numeric time/flux rows. Check the column names and file format.");
  points.sort((a, b) => a.time - b.time);
  const unique = [];
  for (const point of points) {
    const previous = unique[unique.length - 1];
    if (previous && point.time === previous.time) {
      const previousWeight = previous.error ? 1 / (previous.error * previous.error) : 1;
      const nextWeight = point.error ? 1 / (point.error * point.error) : 1;
      previous.flux = (previous.flux * previousWeight + point.flux * nextWeight) / (previousWeight + nextWeight);
      previous.error = previous.error && point.error ? Math.sqrt(1 / (previousWeight + nextWeight)) : (previous.error || point.error);
      previous.quality = Math.max(previous.quality || 0, point.quality || 0);
      continue;
    }
    unique.push(point);
  }
  if (unique.length < 10 || unique[unique.length - 1].time <= unique[0].time) {
    throw new Error("The time column must contain at least 10 distinct observations spanning a non-zero interval.");
  }
  return unique;
}
