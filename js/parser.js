// LumenDip data parser: CSV, TSV and whitespace-delimited photometry.
export function parseLightCurve(input, options = {}) {
  if (typeof input !== "string" || !input.trim()) throw new Error("The selected file is empty.");
  const lines = input.replace(/^\uFEFF/, "").split(/\r?\n/);
  const rows = lines.map((line) => line.trim()).filter((line) => line && !line.startsWith("#") && !line.startsWith("//"));
  if (rows.length < 10) throw new Error("At least 10 usable time/flux rows are required.");

  const delimiter = rows[0].includes(",") ? "," : rows[0].includes("\t") ? "\t" : rows[0].includes(";") ? ";" : "whitespace";
  const split = (line) => delimiter === "whitespace" ? line.trim().split(/\s+/) : line.split(delimiter).map((v) => v.trim().replace(/^["']|["']$/g, ""));
  const first = split(rows[0]);
  const numeric = (v) => v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v));
  let timeIndex = Number.isInteger(options.timeColumn) ? options.timeColumn : 0;
  let fluxIndex = Number.isInteger(options.fluxColumn) ? options.fluxColumn : 1;
  let start = 0;

  if (!numeric(first[timeIndex]) || !numeric(first[fluxIndex])) {
    const headers = first.map((h) => h.toLowerCase().replace(/[\s-]+/g, "_"));
    const detectedTime = headers.findIndex((h) => /^(time|t|bjd|jd|btjd|time_bjd|time_btjd)$/.test(h) || h.includes("time"));
    const detectedFlux = headers.findIndex((h) => /flux|brightness|relative_intensity/.test(h));
    if (detectedTime >= 0) timeIndex = detectedTime;
    if (detectedFlux >= 0) fluxIndex = detectedFlux;
    start = 1;
  }

  const points = [];
  for (let i = start; i < rows.length; i += 1) {
    const cells = split(rows[i]);
    const time = Number(cells[timeIndex]);
    const flux = Number(cells[fluxIndex]);
    if (!Number.isFinite(time) || !Number.isFinite(flux)) continue;
    const errorCell = cells.find((_, index) => index !== timeIndex && index !== fluxIndex && Number.isFinite(Number(cells[index])));
    const error = errorCell === undefined ? null : Number(errorCell);
    points.push({ time, flux, error: Number.isFinite(error) && error >= 0 ? error : null });
  }

  if (points.length < 10) throw new Error("Could not find at least 10 valid numeric time/flux rows. Check the column order and file format.");
  points.sort((a, b) => a.time - b.time);
  const unique = [];
  for (const point of points) {
    const previous = unique[unique.length - 1];
    if (previous && point.time === previous.time) {
      previous.flux = (previous.flux + point.flux) / 2;
      continue;
    }
    unique.push(point);
  }
  if (unique.length < 10 || unique[unique.length - 1].time <= unique[0].time) {
    throw new Error("The time column must contain at least 10 distinct, increasing observations.");
  }
  return unique;
}
