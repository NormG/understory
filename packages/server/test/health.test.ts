import { describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { librarianHealth } from "../src/health.js";

describe("librarianHealth", () => {
  it("reports awake when no dream busy file exists", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-health-"));
    try {
      const health = await librarianHealth({ XDG_RUNTIME_DIR: dir });
      expect(health).toEqual({ ok: true, librarian: "awake", dreaming: false });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("reports napping while this process holds the dream slot", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-health-"));
    try {
      await fs.writeFile(path.join(dir, "librarian-dream.busy"), `${process.pid}\n`, "utf-8");
      const health = await librarianHealth({ XDG_RUNTIME_DIR: dir });
      expect(health).toEqual({ ok: true, librarian: "napping", dreaming: true });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
