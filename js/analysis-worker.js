import { analyzeLightCurve } from "./analysis.js";
self.addEventListener("message", (event) => {
  const { id, points, options } = event.data || {};
  try {
    const result = analyzeLightCurve(points, options || {});
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: error?.message || "Analysis failed." });
  }
});
