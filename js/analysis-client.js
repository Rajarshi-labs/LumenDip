import { analyzeLightCurve } from "./analysis.js";

function abortError(message) {
  const error = new Error(message || "Analysis was cancelled.");
  error.name = "AbortError";
  return error;
}

export class AnalysisWorkerClient {
  constructor(options = {}) {
    this.workerFactory = options.workerFactory || (() =>
      new Worker(new URL("./analysis-worker.js", import.meta.url), { type: "module" }));
    this.fallback = options.fallback || analyzeLightCurve;
    this.worker = null;
    this.requestId = 0;
    this.pending = null;
    this.disposed = false;
  }

  createWorker() {
    if (this.worker || this.disposed) return this.worker;
    try {
      const worker = this.workerFactory();
      if (!worker) return null;
      worker.addEventListener("message", (event) => {
        // A terminated worker can still have an event queued. It must never
        // complete a request owned by a newer worker instance.
        if (this.worker !== worker) return;
        const message = event.data || {};
        const pending = this.pending;
        if (!pending || message.id !== pending.id) return;
        this.pending = null;
        if (message.error) pending.reject(new Error(message.error));
        else pending.resolve(message.result);
      });
      worker.addEventListener("error", (event) => {
        // Ignore late errors from workers that were superseded or cancelled.
        // Without this identity check, an old worker can terminate the
        // replacement worker and reject its pending analysis.
        if (this.worker !== worker) return;
        this.worker = null;
        worker.terminate();
        const pending = this.pending;
        this.pending = null;
        pending?.reject(new Error(event.message || "Analysis worker crashed."));
      });
      this.worker = worker;
      return worker;
    } catch {
      return null;
    }
  }

  run(points, options = {}) {
    if (this.disposed) return Promise.reject(new Error("Analysis worker client has been disposed."));
    // One analysis at a time. Newer requests terminate the previous worker so
    // a stale BLS/bootstrap search cannot continue consuming CPU in the background.
    this.cancel("Superseded by a newer analysis.");
    const id = this.requestId;
    const worker = this.createWorker();
    if (!worker) {
      return Promise.resolve().then(() => {
        if (this.disposed) throw abortError("Analysis client was disposed.");
        if (id !== this.requestId) throw abortError("Analysis was superseded before the local fallback started.");
        return this.fallback(points, options);
      });
    }

    return new Promise((resolve, reject) => {
      this.pending = { id, resolve, reject };
      try {
        worker.postMessage({ id, points, options });
      } catch (error) {
        this.pending = null;
        reject(error);
      }
    });
  }

  cancel(reason = "Analysis was cancelled.") {
    this.requestId += 1;
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    const pending = this.pending;
    this.pending = null;
    pending?.reject(abortError(reason));
  }

  dispose() {
    if (this.disposed) return;
    this.cancel("Analysis client was disposed.");
    this.disposed = true;
  }
}
