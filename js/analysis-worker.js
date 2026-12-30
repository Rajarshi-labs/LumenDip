import { analyzeLightCurve } from "./analysis.js";

self.addEventListener("message", (event) => {
  const message = event?.data;
  if (!message || !Number.isSafeInteger(message.id) || message.id < 1) return;

  const { id, points, options } = message;
  try {
    const result = analyzeLightCurve(points, options && typeof options === "object" ? options : {});
    self.postMessage({ id, result });
  } catch (error) {
    // Keep the worker protocol serializable even for non-Error exceptions.
    self.postMessage({
      id,
      error: error instanceof Error ? error.message : "Analysis failed."
    });
  }
});
