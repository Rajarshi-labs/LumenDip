import { analyzeLightCurve } from "./analysis.js";
import {
  MAX_INLINE_ANALYSIS_POINTS,
  resolveAnalysisWorkerTimeout
} from "./limits.js";

function abortError(message) {
  const error = new Error(message || "Analysis was cancelled.");
  error.name = "AbortError";
  return error;
}

function timeoutError(timeoutMs) {
  const elapsed = timeoutMs >= 1000
    ? Math.ceil(timeoutMs / 1000) + " seconds"
    : timeoutMs + " ms";
  const error = new Error(
    "Analysis worker did not respond within " + elapsed + ". Try fewer observations or a narrower period-search range."
  );
  error.name = "TimeoutError";
  return error;
}

export class AnalysisWorkerClient {
  constructor(options = {}) {
    this.workerFactory = options.workerFactory || (() =>
      new Worker(new URL("./analysis-worker.js", import.meta.url), { type: "module" }));
    this.fallback = options.fallback || analyzeLightCurve;
    this.timeoutMs = resolveAnalysisWorkerTimeout(options.timeoutMs);
    this.maxFallbackPoints = Number.isSafeInteger(options.maxFallbackPoints) && options.maxFallbackPoints >= 10
      ? options.maxFallbackPoints
      : MAX_INLINE_ANALYSIS_POINTS;
    this.worker = null;
    this.requestId = 0;
    this.pending = null;
    this.disposed = false;
  }

  clearPendingTimeout(pending) {
    if (pending?.timeoutId !== null && pending?.timeoutId !== undefined) {
      clearTimeout(pending.timeoutId);
      pending.timeoutId = null;
    }
  }

  terminateWorker(worker) {
    try {
      worker?.terminate?.();
    } catch {
      // A worker that has already exited is considered terminated.
    }
  }

  failWorker(worker, error) {
    if (this.worker !== worker) return;
    this.worker = null;
    this.terminateWorker(worker);
    const pending = this.pending;
    this.pending = null;
    this.clearPendingTimeout(pending);
    pending?.reject(error);
  }

  completePending(pending, result) {
    if (this.pending !== pending) return;
    this.pending = null;
    this.clearPendingTimeout(pending);
    pending.resolve(result);
  }

  rejectPending(pending, error) {
    if (this.pending !== pending) return;
    this.pending = null;
    this.clearPendingTimeout(pending);
    pending.reject(error);
  }

  createWorker() {
    if (this.worker || this.disposed) return this.worker;
    let worker = null;
    try {
      worker = this.workerFactory();
      if (!worker || typeof worker.addEventListener !== "function" || typeof worker.postMessage !== "function") {
        this.terminateWorker(worker);
        return null;
      }
      worker.addEventListener("message", (event) => {
        if (this.worker !== worker) return;
        const message = event?.data;
        const pending = this.pending;
        if (!pending || !message || message.id !== pending.id) return;
        if (Object.prototype.hasOwnProperty.call(message, "error")) {
          this.rejectPending(pending, new Error(String(message.error || "Analysis failed.")));
          return;
        }
        if (!Object.prototype.hasOwnProperty.call(message, "result")) {
          this.failWorker(worker, new Error("Analysis worker returned an invalid response."));
          return;
        }
        this.completePending(pending, message.result);
      });
      worker.addEventListener("error", (event) => {
        if (this.worker !== worker) return;
        event?.preventDefault?.();
        this.failWorker(worker, new Error(event?.message || "Analysis worker crashed."));
      });
      worker.addEventListener("messageerror", () => {
        if (this.worker !== worker) return;
        this.failWorker(worker, new Error("Analysis worker returned a message that could not be decoded."));
      });
      this.worker = worker;
      return worker;
    } catch {
      this.terminateWorker(worker);
      return null;
    }
  }

  run(points, options = {}) {
    if (this.disposed) return Promise.reject(new Error("Analysis worker client has been disposed."));
    // Only one search may consume CPU at a time. Termination is the reliable
    // cancellation mechanism because the worker's scientific routine is synchronous.
    this.cancel("Superseded by a newer analysis.");
    const id = this.requestId;
    const worker = this.createWorker();
    if (!worker) {
      if (Array.isArray(points) && points.length > this.maxFallbackPoints) {
        return Promise.reject(new Error(
          "Background analysis workers are unavailable. Main-thread fallback is limited to " +
          this.maxFallbackPoints.toLocaleString() + " observations to prevent the page from freezing."
        ));
      }
      return Promise.resolve().then(async () => {
        if (this.disposed) throw abortError("Analysis client was disposed.");
        if (id !== this.requestId) throw abortError("Analysis was superseded before the local fallback started.");
        const result = await this.fallback(points, options);
        // A synchronous fallback cannot be interrupted once it starts. This
        // second check still suppresses stale results from asynchronous fallbacks.
        if (this.disposed) throw abortError("Analysis client was disposed.");
        if (id !== this.requestId) throw abortError("Analysis was superseded during local fallback.");
        return result;
      });
    }

    return new Promise((resolve, reject) => {
      const pending = { id, resolve, reject, timeoutId: null };
      this.pending = pending;
      pending.timeoutId = setTimeout(() => {
        if (this.worker !== worker || this.pending !== pending) return;
        this.failWorker(worker, timeoutError(this.timeoutMs));
      }, this.timeoutMs);
      try {
        worker.postMessage({ id, points, options });
      } catch (error) {
        this.failWorker(worker, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  cancel(reason = "Analysis was cancelled.") {
    this.requestId += 1;
    const worker = this.worker;
    this.worker = null;
    if (worker) this.terminateWorker(worker);
    const pending = this.pending;
    this.pending = null;
    this.clearPendingTimeout(pending);
    pending?.reject(abortError(reason));
  }

  dispose() {
    if (this.disposed) return;
    this.cancel("Analysis client was disposed.");
    this.disposed = true;
  }
}
