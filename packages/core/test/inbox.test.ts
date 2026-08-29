import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { archiveInbox, countInbox, enqueueInbox, formatInboxSignal, listInbox } from "../src/agent/inbox.js";

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-inbox-"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("inbox", () => {
  it("enqueues notes oldest-first and counts them", async () => {
    const a = await enqueueInbox(root, "My name is Norm.", "/people/norm.md");
    const b = await enqueueInbox(root, "Prefer local models.");
    expect(await countInbox(root)).toBe(2);
    const listed = await listInbox(root);
    expect(listed.map((n) => n.id)).toEqual([a.id, b.id]);
    expect(listed[0].content).toBe("My name is Norm.");
    expect(listed[0].kind).toBe("add");
    expect(listed[0].suggestedPath).toBe("/people/norm.md");
  });

  it("queues update notes separately from adds", async () => {
    const u = await enqueueInbox(root, "Correct the live model to qwen3-14b-ctx8k.", undefined, "update");
    expect(u.kind).toBe("update");
    const listed = await listInbox(root);
    expect(listed).toHaveLength(1);
    expect(listed[0].kind).toBe("update");
    expect(listed[0].content).toContain("qwen3-14b-ctx8k");
    expect(formatInboxSignal(listed)).toContain('kind="update"');
    expect(formatInboxSignal(listed)).toContain("append_body");
  });

  it("treats on-disk notes without kind as add", async () => {
    const dir = path.join(root, ".inbox");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "legacy.json"),
      JSON.stringify({ id: "legacy", queuedAt: "2026-08-22T00:00:00.000Z", content: "old note" }),
      "utf-8"
    );
    const listed = await listInbox(root);
    expect(listed[0].kind).toBe("add");
    expect(listed[0].content).toBe("old note");
  });

  it("stores the private flag", async () => {
    const note = await enqueueInbox(root, "box note", "/x.md", "add", { private: true });
    expect(note.private).toBe(true);
    const listed = await listInbox(root);
    expect(listed[0].private).toBe(true);
  });

  it("refuses empty content", async () => {
    await expect(enqueueInbox(root, "   ")).rejects.toThrow(/empty/);
  });

  it("archives notes into .inbox/done and drops them from pending", async () => {
    const a = await enqueueInbox(root, "fact one");
    await enqueueInbox(root, "fact two");
    await archiveInbox(root, [a.id]);
    expect(await countInbox(root)).toBe(1);
    const done = await fs.readdir(path.join(root, ".inbox", "done"));
    expect(done).toEqual([`${a.id}.json`]);
  });

  it("caps a dream batch at three notes and leaves the rest pending", async () => {
    for (let i = 0; i < 5; i++) await enqueueInbox(root, `fact ${i}`);
    expect(await countInbox(root)).toBe(5);
    expect(await listInbox(root)).toHaveLength(3);
  });
});
