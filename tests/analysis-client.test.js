import test from "node:test";
import assert from "node:assert/strict";
import { AnalysisWorkerClient } from "../js/analysis-client.js";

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
  terminate() {
    this.terminated = true;
  }
  emit(name, data) {
    for (const callback of this.listeners.get(name) || []) callback({ data, message: data?.message });
  }
}

test("worker client returns a result only for its active request", async () => {
  const workers = [];
  const client = new AnalysisWorkerClient({
    workerFactory: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    }
  });
  const promise = client.run([{ time: 0, flux: 1 }], { minPeriodDays: 1 });
  assert.equal(workers.length, 1);
  assert.equal(workers[0].messages[0].id, 1);
  workers[0].emit("message", { id: 1, result: { periodDays: 2.5 } });
  assert.deepEqual(await promise, { periodDays: 2.5 });
  client.dispose();
});

test("a newer analysis terminates the old worker and rejects the superseded request", async () => {
  const workers = [];
  const client = new AnalysisWorkerClient({
    workerFactory: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    }
  });
  const first = client.run([], {});
  const firstRejected = assert.rejects(first, (error) => error.name === "AbortError");
  const second = client.run([], {});
  await firstRejected;
  assert.equal(workers.length, 2);
  assert.equal(workers[0].terminated, true);
  assert.equal(workers[1].terminated, false);
  workers[1].emit("message", { id: 2, result: { periodDays: 3.4 } });
  assert.deepEqual(await second, { periodDays: 3.4 });
  client.dispose();
});

test("worker crashes reject the pending request and allow a fresh worker", async () => {
  const workers = [];
  const client = new AnalysisWorkerClient({
    workerFactory: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    }
  });
  const first = client.run([], {});
  const rejected = assert.rejects(first, /worker process crashed/i);
  workers[0].emit("error", { message: "worker process crashed" });
  await rejected;
  assert.equal(workers[0].terminated, true);
  const second = client.run([], {});
  assert.equal(workers.length, 2);
  workers[1].emit("message", { id: 2, result: { ok: true } });
  assert.deepEqual(await second, { ok: true });
  client.dispose();
});

test("postMessage errors reject the current request without leaving a pending worker promise", async () => {
  const workers = [];
  const client = new AnalysisWorkerClient({
    workerFactory: () => {
      const worker = new FakeWorker();
      if (!workers.length) worker.throwOnPost = true;
      workers.push(worker);
      return worker;
    }
  });
  await assert.rejects(client.run([], {}), /Data clone failed/);
  const second = client.run([], {});
  const secondRejected = assert.rejects(second, (error) => error.name === "AbortError");
  client.cancel();
  await secondRejected;
  assert.equal(workers.length, 2);
  assert.equal(workers[0].terminated, true);
});

test("worker construction failure falls back to local analysis", async () => {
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

test("a superseded local fallback is rejected before it starts", async () => {
  let fallbackCalls = 0;
  const client = new AnalysisWorkerClient({
    workerFactory: () => { throw new Error("Workers unavailable"); },
    fallback: (points) => {
      fallbackCalls += 1;
      return { count: points.length };
    }
  });
  const first = client.run([1, 2, 3], {});
  const firstRejected = assert.rejects(first, (error) => error.name === "AbortError");
  const second = client.run([4, 5], {});
  await firstRejected;
  assert.deepEqual(await second, { count: 2 });
  assert.equal(fallbackCalls, 1);
  client.dispose();
});

test("a late error from a superseded worker cannot terminate the replacement worker", async () => {
  const workers = [];
  const client = new AnalysisWorkerClient({
    workerFactory: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    }
  });

  const first = client.run([], {});
  const firstRejected = assert.rejects(first, (error) => error.name === "AbortError");
  const second = client.run([], {});
  await firstRejected;

  assert.equal(workers.length, 2);
  assert.equal(workers[0].terminated, true);
  assert.equal(workers[1].terminated, false);

  // Simulate an already-queued event arriving after terminate() and replacement.
  workers[0].emit("error", { message: "late failure from old worker" });
  assert.equal(workers[1].terminated, false);

  workers[1].emit("message", { id: 2, result: { periodDays: 4.2 } });
  assert.deepEqual(await second, { periodDays: 4.2 });
  client.dispose();
});
