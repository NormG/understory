import { listInbox, parseDuration, runClerk, type KnowledgeBase } from "@understory/core";

const MIN_INTERVAL_MS = 10_000;

export interface ClerkSweepOptions {
  /** Keep the process alive for a clerk-only process (no HTTP server). */
  keepProcessAlive?: boolean;
}

/**
 * Mail clerk loop: drain `.inbox/` with runClerk (no LLM).
 * Hinted adds whose path exists are appended and archived. The rest stays
 * for the stacks librarian.
 * @param kb Bundle
 * @param options keepProcessAlive for the clerk process
 */
export function startClerkSweep(kb: KnowledgeBase, options: ClerkSweepOptions = {}): void {
  const raw = process.env.CLERK_INTERVAL ?? "1m";
  const interval = parseDuration(raw);
  if (!interval) {
    console.error(`[understory] invalid CLERK_INTERVAL "${raw}" — clerk sweep disabled`);
    return;
  }
  const every = Math.max(interval, MIN_INTERVAL_MS);
  console.log(
    `[understory] mail clerk: sweeping mailbox every ${raw}${every !== interval ? " (clamped to 10s minimum)" : ""}`
  );

  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const notes = await listInbox(kb.bundle.root);
      if (notes.length === 0) return;
      const report = await runClerk(kb, notes);
      if (report.filed.length > 0) {
        console.log(
          `[understory] clerk filed ${report.filed.length} note(s)` +
            (report.filesChanged.length ? ` → ${report.filesChanged.join(", ")}` : "")
        );
      }
      if (report.skipped.length > 0) {
        console.log(`[understory] clerk left ${report.skipped.length} note(s) for stacks`);
      }
    } catch (err) {
      console.error(`[understory] clerk sweep failed: ${(err as Error).message}`);
    } finally {
      busy = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), every);
  if (!options.keepProcessAlive) timer.unref();
}
