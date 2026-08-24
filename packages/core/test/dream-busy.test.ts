import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearDreamBusy, dreamBusyPath, isDreamBusy, markDreamBusy } from "../src/agent/dream-busy.js";

let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-busy-"));
  env = { XDG_RUNTIME_DIR: dir };
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("dream busy marker", () => {
  it("is idle when no file exists", async () => {
    expect(await isDreamBusy(env)).toBe(false);
  });

  it("is busy while this process holds the marker", async () => {
    await markDreamBusy(env);
    expect(await isDreamBusy(env)).toBe(true);
    await clearDreamBusy(env);
    expect(await isDreamBusy(env)).toBe(false);
  });

  it("clears a stale pid and reports idle", async () => {
    await fs.writeFile(dreamBusyPath(env), "999999999\n", "utf-8");
    expect(await isDreamBusy(env)).toBe(false);
    await expect(fs.access(dreamBusyPath(env))).rejects.toThrow();
  });
});
