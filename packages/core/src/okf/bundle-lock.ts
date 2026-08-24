import { promises as fs } from "node:fs";
import path from "node:path";

const LOCK_NAME = ".bundle.lock";
const RETRY_MS = 50;
const TIMEOUT_MS = 60_000;

/**
 * Cross-process mutex for bundle mutations (desk/clerk vs stacks).
 * @param bundleRoot OKF bundle root
 * @param fn Critical section
 * @returns fn's result
 */
export async function withBundleLock<T>(bundleRoot: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = path.join(bundleRoot, LOCK_NAME);
  const deadline = Date.now() + TIMEOUT_MS;
  while (true) {
    try {
      const fh = await fs.open(lockPath, "wx");
      try {
        await fh.writeFile(String(process.pid), "utf-8");
        return await fn();
      } finally {
        await fh.close();
        await fs.unlink(lockPath).catch(() => {
          // Lock already removed.
        });
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      if (Date.now() > deadline) {
        throw new Error(`bundle lock timed out after ${TIMEOUT_MS}ms: ${lockPath}`);
      }
      await stealStaleLock(lockPath);
      await new Promise((r) => setTimeout(r, RETRY_MS));
    }
  }
}

async function stealStaleLock(lockPath: string): Promise<void> {
  let raw: string;
  try {
    raw = await fs.readFile(lockPath, "utf-8");
  } catch {
    return;
  }
  const pid = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(pid) || pidAlive(pid)) return;
  await fs.unlink(lockPath).catch(() => {
    // Another waiter won the unlink.
  });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
