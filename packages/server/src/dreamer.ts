import {
  clearDreamBusy,
  countInbox,
  dreamHasOwedWork,
  markDreamBusy,
  parseDuration,
  runDream,
  warmupOllamaModel,
  type KnowledgeBase,
} from "@understory/core";
import { DEFAULT_DREAM_TZ, DEFAULT_NIGHT_HOURS, resolveDreamSchedule } from "./dream-schedule.js";

const MIN_INTERVAL_MS = 5 * 60_000;

export interface DreamerOptions {
  /** Keep the process alive for a stacks-only process (no HTTP server). */
  keepProcessAlive?: boolean;
}

/**
 * Background dreamer: runs a consolidation pass every DREAM_INTERVAL
 * (e.g. "6h"). Opt-in — unset means no background token spend. Night
 * (DREAM_NIGHT_HOURS, default 22-7 in DREAM_TZ) can use a shorter
 * DREAM_INTERVAL_NIGHT so leftover inbox/orphans get another pass before
 * morning. The first scheduled run is one *current* interval after boot
 * (or after catch-up). If the inbox, orphans, or broken links already
 * need work, a catch-up runs immediately so a restart cannot skip an
 * owed dream. Each run warms an Ollama primary (`num_predict: 0`) when
 * the endpoint looks like Ollama, so a cold load cannot consume the
 * dream HTTP timeout. A busy file tells the desk to wait. Inbox-only
 * batches drain leftover notes in the same nap.
 * @param kb Bundle
 * @param options keepProcessAlive for the stacks process
 */
export function startDreamer(kb: KnowledgeBase, options: DreamerOptions = {}): void {
  const boot = resolveDreamSchedule(parseDuration, process.env, new Date(), MIN_INTERVAL_MS);
  if (!boot) {
    const raw = process.env.DREAM_INTERVAL;
    if (raw) console.error(`[understory] invalid DREAM_INTERVAL "${raw}" — dreaming disabled`);
    else console.log("[understory] dreaming: disabled (set DREAM_INTERVAL, e.g. 6h, to enable)");
    return;
  }
  const nightRaw = process.env.DREAM_INTERVAL_NIGHT?.trim();
  const tz = process.env.DREAM_TZ?.trim() || DEFAULT_DREAM_TZ;
  const hours = process.env.DREAM_NIGHT_HOURS?.trim() || DEFAULT_NIGHT_HOURS;
  const nightBit = nightRaw
    ? `; night ${hours} ${tz}: ${nightRaw}`
    : "";
  console.log(`[understory] dreaming: every ${process.env.DREAM_INTERVAL}${nightBit}`);

  let busy = false;
  const tick = async (reason: "interval" | "catch-up"): Promise<void> => {
    if (busy) return;
    busy = true;
    await markDreamBusy();
    try {
      if (reason === "catch-up") console.log("[understory] dream catch-up: owed work at start");
      try {
        const pinned = await warmupOllamaModel();
        if (pinned) console.log("[understory] dream warmup: model pinned");
      } catch (err) {
        console.error(`[understory] dream warmup failed: ${(err as Error).message}`);
      }
      for (;;) {
        const report = await runDream(kb);
        logDreamReport(report);
        if (!report.ran || report.ok === false) break;
        const pending = await countInbox(kb.bundle.root);
        if (pending === 0) break;
        console.log(`[understory] dream next batch: ${pending} note(s) still queued`);
      }
    } catch (err) {
      console.error(`[understory] dream failed: ${(err as Error).message}`);
    } finally {
      await clearDreamBusy();
      busy = false;
    }
  };

  const scheduleNext = (): void => {
    const sched = resolveDreamSchedule(parseDuration, process.env, new Date(), MIN_INTERVAL_MS);
    if (!sched) return;
    const when = sched.night ? `night ${sched.label}` : sched.label;
    console.log(`[understory] dream next: ${when}`);
    const timer = setTimeout(() => {
      void tick("interval").finally(() => scheduleNext());
    }, sched.ms);
    if (!options.keepProcessAlive) {
      timer.unref();
    }
  };

  void dreamHasOwedWork(kb)
    .then(async (owed) => {
      if (owed) await tick("catch-up");
      scheduleNext();
    })
    .catch((err: unknown) => {
      console.error(`[understory] dream catch-up check failed: ${(err as Error).message}`);
      scheduleNext();
    });
}

function logDreamReport(report: {
  ran: boolean;
  ok?: boolean;
  reason?: string;
  summary?: string;
  filesChanged?: string[];
}): void {
  if (!report.ran) {
    console.log(`[understory] dream skipped: ${report.reason}`);
    return;
  }
  if (report.ok === false) {
    console.error(
      `[understory] dream failed: ${report.filesChanged?.length ?? 0} file(s) changed — ${truncate(report.summary ?? "", 200)}`
    );
    return;
  }
  console.log(
    `[understory] dream complete: ${report.filesChanged?.length ?? 0} file(s) changed — ${truncate(report.summary ?? "", 200)}`
  );
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
