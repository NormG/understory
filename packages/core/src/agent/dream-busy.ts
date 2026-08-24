import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Runtime marker that stacks is in a dream. Desk LLM tools should wait
 * so they do not contend for the same local inference slot.
 * @param env XDG_RUNTIME_DIR
 * @returns Absolute path of the busy file
 */
export function dreamBusyPath(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.XDG_RUNTIME_DIR?.trim() || "/tmp";
  return path.join(dir, "librarian-dream.busy");
}

/**
 * Record that this process holds the dream slot.
 * @param env XDG_RUNTIME_DIR
 */
export async function markDreamBusy(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await fs.writeFile(dreamBusyPath(env), `${process.pid}\n${new Date().toISOString()}\n`, "utf-8");
}

/**
 * Drop the marker. Missing file is the idle state.
 * @param env XDG_RUNTIME_DIR
 */
export async function clearDreamBusy(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    await fs.unlink(dreamBusyPath(env));
  } catch {
    // Idle: no marker, or already cleared after a crash.
  }
}

/**
 * True when a live stacks process holds the dream slot. A stale pid file
 * (crash) is removed and treated as idle.
 * @param env XDG_RUNTIME_DIR
 * @returns whether a dream is in progress
 */
export async function isDreamBusy(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const p = dreamBusyPath(env);
  let raw: string;
  try {
    raw = await fs.readFile(p, "utf-8");
  } catch {
    return false;
  }
  const pid = Number(raw.split("\n")[0]);
  if (!Number.isInteger(pid) || pid <= 0) {
    await clearDreamBusy(env);
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    await clearDreamBusy(env);
    return false;
  }
}
