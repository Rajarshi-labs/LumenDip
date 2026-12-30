import test from "node:test";
import assert from "node:assert/strict";
import { AnalysisWorkerClient } from "../js/analysis-client.js";
import {
  DEFAULT_ANALYSIS_WORKER_TIMEOUT_MS,
  MAX_ANALYSIS_WORKER_TIMEOUT_MS,
  resolveAnalysisWorkerTimeout
} from "../js/limits.js";

class FakeWorker {
  constructor() {
    this.listeners = new Map();
    this.messages = [];
    this.terminated = false;
    this.throwOnPost = false;
  }
  addEventListener(name, callback) {
    const listeners = this.listeners.get(name) || [];
    listeners.push(callback);
    this.listeners.set(name, listeners);
  }
  postMessage(message) {
    if (this.throwOnPost) throw new Error("Data clone failed");
    this.messages.push(message);
  }
  terminate() { this.terminated = true; }
  emit(name, data) {
    for (const callback of this.listeners.get(name) || []) callback({ data, message: data?.message, preventDefault() {} });
  }
}

function clientWithWorkers(options = {}) {
  const workers = [];
  const client = new AnalysisWorkerClient({
    ...options,
    workerFactory: options.workerFactory || (() => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    })
  });
  return { client, workers };
}

test("worker client returns a result only for its active request", async () => {
  const { client, workers } = clientWithWorkers();
  const promise = client.run([{ time: 0, flux: 1 }], { minPeriodDays: 1 });
  assert.equal(workers.length, 1);
  assert.equal(workers[0].messages[0].id, 1);
  workers[0].emit("message", { id: 1, result: { periodDays: 2.5 } });
  assert.deepEqual(await promise, { periodDays: 2.5 });
  client.dispose();
});

test("newer analysis terminates old worker and rejects the superseded request", async () => {
  const { client, workers } = clientWithWorkers();
  const first = client.run([], {});
  const firstRejected = assert.rejects(first, (error) => error.name === "AbortError");
  const second = client.run([], {});
  await firstRejected;
  assert.equal(workers.length, 2);
  assert.equal(workers[0].terminated, true);
  workers[1].emit("message", { id: 2, result: { periodDays: 3.4 } });
  assert.deepEqual(await second, { periodDays: 3.4 });
  client.dispose();
});

test("worker crashes reject pending request and allow a fresh worker", async () => {
  const { client, workers } = clientWithWorkers();
  const first = client.run([], {});
  const rejected = assert.rejects(first, /worker process crashed/i);
  workers[0].emit("error", { message: "worker process crashed" });
  await rejected;
  assert.equal(workers[0].terminated, true);
  const second = client.run([], {});
  workers[1].emit("message", { id: 2, result: { ok: true } });
  assert.deepEqual(await second, { ok: true });
  client.dispose();
});

test("message deserialization failures terminate the worker and reject the request", async () => {
  const { client, workers } = clientWithWorkers();
  const pending = client.run([], {});
  const rejected = assert.rejects(pending, /could not be decoded/i);
  workers[0].emit("messageerror", {});
  await rejected;
  assert.equal(workers[0].terminated, true);
  client.dispose();
});

test("a malformed matching response rejects instead of resolving undefined", async () => {
  const { client, workers } = clientWithWorkers();
  const pending = client.run([], {});
  const rejected = assert.rejects(pending, /invalid response/i);
  workers[0].emit("message", { id: 1 });
  await rejected;
  assert.equal(workers[0].terminated, true);
  client.dispose();
});

test("postMessage errors terminate the unusable worker and clear the request", async () => {
  const { client, workers } = clientWithWorkers({
    workerFactory: (() => {
      let count = 0;
      return () => {
        const worker = new FakeWorker();
        if (count++ === 0) worker.throwOnPost = true;
        workers.push(worker);
        return worker;
      };
    })()
  });
  await assert.rejects(client.run([], {}), /Data clone failed/);
  assert.equal(workers[0].terminated, true);
  const second = client.run([], {});
  workers[1].emit("message", { id: 2, result: { ok: true } });
  assert.deepEqual(await second, { ok: true });
  client.dispose();
});

test("worker construction failure falls back for small datasets", async () => {
  const client = new AnalysisWorkerClient({
    workerFactory: () => { throw new Error("Workers unavailable"); },
    fallback: (points, options) => ({ count: points.length, options })
  });
  assert.deepEqual(await client.run([1, 2, 3], { maxPeriodDays: 5 }), {
    count: 3,
    options: { maxPeriodDays: 5 }
  });
  client.dispose();
  await assert.rejects(client.run([], {}), /disposed/);
});

test("worker construction failure refuses an oversized main-thread fallback", async () => {
  let fallbackCalls = 0;
  const client = new AnalysisWorkerClient({
    workerFactory: () => null,
    fallback: () => { fallbackCalls += 1; return {}; },
    maxFallbackPoints: 10
  });
  await assert.rejects(client.run(Array(11).fill({ time: 0, flux: 1 }), {}), /limited to 10 observations/i);
  assert.equal(fallbackCalls, 0);
  client.dispose();
});

test("a superseded fallback result is rejected after an asynchronous fallback resolves", async () => {
  let releaseFirst;
  let calls = 0;
  const client = new AnalysisWorkerClient({
    workerFactory: () => null,
    fallback: () => {
      calls += 1;
      if (calls === 1) return new Promise((resolve) => { releaseFirst = resolve; });
      return { current: true };
    }
  });
  const first = client.run([], {});
  await Promise.resolve();
  const firstRejected = assert.rejects(first, (error) => error.name === "AbortError");
  const second = client.run([], {});
  releaseFirst({ stale: true });
  await firstRejected;
  assert.deepEqual(await second, { current: true });
  client.dispose();
});

test("a late error from a superseded worker cannot terminate its replacement", async () => {
  const { client, workers } = clientWithWorkers();
  const first = client.run([], {});
  const firstRejected = assert.rejects(first, (error) => error.name === "AbortError");
  const second = client.run([], {});
  await firstRejected;
  workers[0].emit("error", { message: "late failure from old worker" });
  assert.equal(workers[1].terminated, false);
  workers[1].emit("message", { id: 2, result: { periodDays: 4.2 } });
  assert.deepEqual(await second, { periodDays: 4.2 });
  client.dispose();
});

test("a non-responsive worker times out, terminates and can be replaced", async () => {
  const { client, workers } = clientWithWorkers({ timeoutMs: 15 });
  const pending = client.run([], {});
  await assert.rejects(pending, (error) => error.name === "TimeoutError" && /15 ms/.test(error.message));
  assert.equal(workers[0].terminated, true);
  const second = client.run([], {});
  workers[1].emit("message", { id: 2, result: { recovered: true } });
  assert.deepEqual(await second, { recovered: true });
  client.dispose();
});

test("successful completion clears its timeout and the client accepts a later request", async () => {
  const { client, workers } = clientWithWorkers({ timeoutMs: 60 });
  const first = client.run([], {});
  workers[0].emit("message", { id: 1, result: { first: true } });
  assert.deepEqual(await first, { first: true });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(workers[0].terminated, false, "the completed request must not time out later");
  const second = client.run([], {});
  assert.equal(workers.length, 2);
  assert.equal(workers[0].terminated, true, "the previous worker is retired before replacement");
  workers[1].emit("message", { id: 2, result: { second: true } });
  assert.deepEqual(await second, { second: true });
  client.dispose();
});

test("disposing a running client rejects the request and terminates the worker", async () => {
  const { client, workers } = clientWithWorkers();
  const pending = client.run([], {});
  const rejected = assert.rejects(pending, (error) => error.name === "AbortError");
  client.dispose();
  await rejected;
  assert.equal(workers[0].terminated, true);
});

test("analysis worker deadlines are finite and clamped to the supported range", () => {
  assert.equal(resolveAnalysisWorkerTimeout(undefined), DEFAULT_ANALYSIS_WORKER_TIMEOUT_MS);
  assert.equal(resolveAnalysisWorkerTimeout("25000"), 25000);
  assert.equal(resolveAnalysisWorkerTimeout("invalid"), DEFAULT_ANALYSIS_WORKER_TIMEOUT_MS);
  assert.equal(resolveAnalysisWorkerTimeout(-5), 1);
  assert.equal(resolveAnalysisWorkerTimeout(MAX_ANALYSIS_WORKER_TIMEOUT_MS * 2), MAX_ANALYSIS_WORKER_TIMEOUT_MS);
});


test("worker-reported analysis errors reject cleanly without becoming successful results", async () => {
  const { client, workers } = clientWithWorkers();
  const pending = client.run([], {});
  const rejected = assert.rejects(pending, /invalid observation table/i);
  workers[0].emit("message", { id: 1, error: "invalid observation table" });
  await rejected;
  assert.equal(workers[0].terminated, false, "a handled scientific input error is not a worker crash");
  client.dispose();
});

test("an unusable worker object is terminated before bounded fallback is used", async () => {
  const invalidWorker = { terminated: false, terminate() { this.terminated = true; } };
  const client = new AnalysisWorkerClient({
    workerFactory: () => invalidWorker,
    fallback: (points) => ({ count: points.length })
  });
  assert.deepEqual(await client.run([1, 2, 3], {}), { count: 3 });
  assert.equal(invalidWorker.terminated, true);
  client.dispose();
});
