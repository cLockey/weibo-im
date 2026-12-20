import { storeGlobals } from "@/server/store/globals";
import { WeiboApiError } from "@/server/weibo/errors";

export interface HistoryLane {
  next: number;
  blocked: number;
  strikes: number;
  running: boolean;
  jobs: { background: boolean; run: () => Promise<void> }[];
}

async function drain(lane: HistoryLane) {
  lane.running = true;
  while (lane.jobs.length) {
    const wait = lane.next - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    const interactive = lane.jobs.findIndex(job => !job.background);
    const [job] = lane.jobs.splice(Math.max(0, interactive), 1);
    await job.run();
  }
  lane.running = false;
}

export function historyRequest<T>(account: string, work: () => Promise<T>, background = false): Promise<T> {
  const lanes = storeGlobals().historyLanes ??= new Map<string, HistoryLane>();
  const lane: HistoryLane = lanes.get(account) ?? { next: 0, blocked: 0, strikes: 0, running: false, jobs: [] };
  lanes.set(account, lane);
  return new Promise((resolve, reject) => {
    lane.jobs.push({ background, async run() {
      if (Date.now() < lane.blocked) {
        reject(new WeiboApiError("历史请求暂缓", 429, "RATE_LIMITED"));
        return;
      }
      lane.next = Date.now() + 150;
      try {
        resolve(await work());
        lane.strikes = 0;
      } catch (error) {
        if (error instanceof WeiboApiError && (error.statusCode === 429 ||
            /^(10022|10023|10024|429|RATE_LIMITED)$/.test(error.errorCode) ||
            /status (429|403)\b/.test(error.message))) {
          lane.blocked = Date.now() + 30000 * 2 ** Math.min(lane.strikes++, 5);
        }
        reject(error);
      }
    } });
    if (!lane.running) void drain(lane);
  });
}

/**
 * Concurrent UI and CLI reads of the same page share one upstream call. The key carries the
 * cursor because two callers asking for different pages cannot be served by a single request.
 */
export function singleFlight<Result>(key: string, run: () => Promise<Result>): Promise<Result> {
  const globals = storeGlobals();
  const existing = globals.inflight.get(key);
  if (existing) {
    return existing as Promise<Result>;
  }
  const pending = run().finally(() => {
    globals.inflight.delete(key);
  });
  globals.inflight.set(key, pending);
  return pending;
}
