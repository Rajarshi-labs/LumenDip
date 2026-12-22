// Lightweight high-DPI canvas plots with no charting dependency.
function setup(canvas) {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.max(320, rect.width);
  const height = Math.max(180, rect.height || 260);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, width, height };
}
function grid(ctx, width, height, left, top, right, bottom, yMin, yMax, yLabel) {
  ctx.clearRect(0, 0, width, height);
  ctx.font = "11px ui-monospace, SFMono-Regular, Consolas, monospace";
  ctx.fillStyle = "#8393a8";
  ctx.strokeStyle = "rgba(160,180,210,.13)";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i += 1) {
    const y = top + (height - top - bottom) * i / 4;
    ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(width - right, y); ctx.stroke();
    const value = yMax - (yMax - yMin) * i / 4;
    ctx.fillText(value.toFixed(4), 6, y + 4);
  }
  for (let i = 0; i <= 5; i += 1) {
    const x = left + (width - left - right) * i / 5;
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, height - bottom); ctx.stroke();
  }
  ctx.fillStyle = "#aebbd0";
  ctx.fillText(yLabel, left, 14);
}
export function drawLightCurve(canvas, points, mode = "raw") {
  const { ctx, width, height } = setup(canvas);
  const left = 66, right = 18, top = 26, bottom = 38;
  if (!points.length) {
    ctx.fillStyle = "#8d9bb0"; ctx.font = "14px system-ui";
    ctx.fillText("Load a light curve or use the sample dataset to begin.", 24, height / 2);
    return;
  }
  const values = points.map((p) => mode === "normalized" ? (p.normalized ?? p.flux) : p.flux);
  const min = values.reduce((a, b) => Math.min(a, b), Infinity), max = values.reduce((a, b) => Math.max(a, b), -Infinity);
  const padding = Math.max((max - min) * .15, Math.abs(max) * .0005, 1e-7);
  const yMin = min - padding, yMax = max + padding;
  grid(ctx, width, height, left, top, right, bottom, yMin, yMax, mode === "normalized" ? "NORMALIZED FLUX" : "RAW FLUX");
  const xMin = points[0].time, xMax = points[points.length - 1].time;
  const x = (t) => left + (t - xMin) / (xMax - xMin || 1) * (width - left - right);
  const y = (v) => top + (yMax - v) / (yMax - yMin) * (height - top - bottom);
  ctx.strokeStyle = "#70d9ef"; ctx.lineWidth = 1.4; ctx.beginPath();
  points.forEach((p, i) => { const px = x(p.time), py = y(mode === "normalized" ? (p.normalized ?? p.flux) : p.flux); if (i) ctx.lineTo(px, py); else ctx.moveTo(px, py); });
  ctx.stroke();
  ctx.fillStyle = "#a7f0f4";
  const step = Math.max(1, Math.floor(points.length / 1800));
  for (let i = 0; i < points.length; i += step) {
    const py = mode === "normalized" ? (points[i].normalized ?? points[i].flux) : points[i].flux;
    ctx.beginPath(); ctx.arc(x(points[i].time), y(py), 1.7, 0, Math.PI * 2); ctx.fill();
  }
  ctx.fillStyle = "#8393a8";
  ctx.fillText("TIME (days)", width / 2 - 30, height - 8);
  return { x, y, xMin, xMax, yMin, yMax };
}
export function drawPhaseCurve(canvas, points) {
  const { ctx, width, height } = setup(canvas);
  const left = 66, right = 18, top = 26, bottom = 38;
  if (!points.length) {
    ctx.fillStyle = "#8d9bb0"; ctx.font = "14px system-ui";
    ctx.fillText("A repeated transit is needed to calculate a meaningful phase fold.", 24, height / 2);
    return;
  }
  const values = points.map((p) => p.normalized);
  const min = Math.min(...values), max = Math.max(...values);
  const padding = Math.max((max - min) * .15, .0002);
  const yMin = min - padding, yMax = max + padding;
  grid(ctx, width, height, left, top, right, bottom, yMin, yMax, "NORMALIZED FLUX");
  const x = (phase) => left + phase * (width - left - right);
  const y = (value) => top + (yMax - value) / (yMax - yMin) * (height - top - bottom);
  ctx.fillStyle = "#73dfc5";
  for (const p of points) { ctx.beginPath(); ctx.arc(x(p.phase), y(p.normalized), 2, 0, Math.PI * 2); ctx.fill(); }
  ctx.fillStyle = "#8393a8"; ctx.fillText("ORBITAL PHASE", width / 2 - 42, height - 8);
}
