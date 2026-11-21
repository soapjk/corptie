import { Worker } from "node:worker_threads";

export function testWorkerAt(url) {
  return workerData => new Worker(url, { workerData });
}
