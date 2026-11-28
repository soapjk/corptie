import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";

// One maintenance page submitted at a time per local database and host. Rejoin
// the tail after commit. The owning job decides how to resume an uncertain write.
const lanes = new Map();
export function scheduleBulkPage(dbPath, commitPage, capacity = 64) {
  const key = resolve(dbPath);
  let lane = lanes.get(key);
  if (!lane) {
    lane = {tail:Promise.resolve(), failures:0, resumeAt:0, pending:0};
    lanes.set(key,lane);
  }
  if (lane.pending >= capacity) {
    return Promise.reject(Object.assign(new Error("The database maintenance queue is full."), {
      code:"STORE_QUEUE_FULL", statusCode:503, outcome:"not_submitted"
    }));
  }
  lane.pending++;
  const page = lane.tail.then(async () => {
    await delay(Math.max(1,lane.resumeAt - Date.now()));
    try {
      const result = await commitPage();
      lane.failures = 0;
      return result;
    } catch (error) {
      if (["STORE_WRITE_TIMEOUT","STORE_QUEUE_TIMEOUT","STORE_QUEUE_FULL"].includes(error.code)) {
        lane.failures = Math.min(7,lane.failures + 1);
        lane.resumeAt = Date.now() + 250 * 2 ** lane.failures;
      }
      throw error;
    }
  });
  const tail = page.catch(() => {});
  lane.tail = tail;
  void tail.then(() => {
    lane.pending--;
    const release = () => { if (lane.tail === tail && lanes.get(key) === lane) lanes.delete(key); };
    if (lane.resumeAt > Date.now()) setTimeout(release,lane.resumeAt - Date.now()).unref();
    else release();
  });
  return page;
}
