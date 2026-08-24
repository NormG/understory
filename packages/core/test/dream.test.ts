import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeBase } from "../src/okf/index.js";
import { dreamHasOwedWork, duplicateCandidates, oversizedConcepts, runDream } from "../src/agent/dream.js";
import { enqueueInbox, listInbox } from "../src/agent/inbox.js";

let root: string;
let kb: KnowledgeBase;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-dream-"));
  kb = new KnowledgeBase(root);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("duplicateCandidates", () => {
  it("flags near-identical title/description pairs and ignores distinct ones", () => {
    const nodes = [
      { path: "/a.md", title: "Billing API rate limits", description: "100 requests per minute per client", links: 1 },
      { path: "/b.md", title: "API rate limits for billing", description: "per client limit of 100 requests per minute", links: 0 },
      { path: "/c.md", title: "Office WiFi", description: "guest network password rotation", links: 0 },
    ];
    const dupes = duplicateCandidates(nodes);
    expect(dupes).toHaveLength(1);
    expect([dupes[0].a, dupes[0].b].sort()).toEqual(["/a.md", "/b.md"]);
    expect(dupes[0].similarity).toBeGreaterThan(0.6);
  });
});

describe("runDream", () => {
  it("skips (no agent run) when the memory is healthy and quiet", async () => {
    // Two concepts linking to each other: no orphans, no broken links, <5 log entries.
    await kb.writeConcept("/a.md", { type: "T", title: "Alpha topic", description: "first subject" }, "See [B](/b.md).", "add a");
    await kb.writeConcept("/b.md", { type: "T", title: "Beta subject", description: "second matter" }, "See [A](/a.md).", "add b");
    const runner = vi.fn();
    const report = await runDream(kb, {}, runner as never);
    expect(report.ran).toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });

  it("dreams when the graph is healthy but the inbox has notes, then archives on write", async () => {
    await kb.writeConcept("/a.md", { type: "T", title: "Alpha topic", description: "first subject" }, "See [B](/b.md).", "add a");
    await kb.writeConcept("/b.md", { type: "T", title: "Beta subject", description: "second matter" }, "See [A](/a.md).", "add b");
    const note = await enqueueInbox(kb.bundle.root, "My name is Norm.", "/people/norm.md");
    const runner = vi.fn(async () => ({
      ok: true,
      result: { summary: "added Norm", filesChanged: ["/people/norm.md"], steps: 2, traceId: "t" },
    }));
    const report = await runDream(kb, {}, runner as never);
    expect(report.ran).toBe(true);
    const instruction = runner.mock.calls[0][1] as unknown as string;
    expect(instruction).toContain("INBOX");
    expect(instruction).toContain("My name is Norm.");
    expect(instruction).toContain('kind="add"');
    expect(await listInbox(kb.bundle.root)).toEqual([]);
    expect(note.id).toBeTruthy();
  });

  it("lets the mail clerk file a hinted add without calling the librarian", async () => {
    await kb.writeConcept("/a.md", { type: "T", title: "Alpha topic", description: "first subject" }, "See [B](/b.md).", "add a");
    await kb.writeConcept("/b.md", { type: "T", title: "Beta subject", description: "second matter" }, "See [A](/a.md).", "add b");
    await enqueueInbox(kb.bundle.root, "Alpha also covers gamma.", "/a.md");
    const runner = vi.fn();
    const report = await runDream(kb, {}, runner as never);
    expect(runner).not.toHaveBeenCalled();
    expect(report.ran).toBe(false);
    expect(report.filesChanged).toEqual(["/a.md"]);
    expect((await kb.readConcept("/a.md")).body).toContain("Alpha also covers gamma.");
    expect(await listInbox(kb.bundle.root)).toEqual([]);
  });

  it("leaves inbox notes in place when the dream writes nothing", async () => {
    await kb.writeConcept("/a.md", { type: "T", title: "Alpha topic", description: "first subject" }, "See [B](/b.md).", "add a");
    await kb.writeConcept("/b.md", { type: "T", title: "Beta subject", description: "second matter" }, "See [A](/a.md).", "add b");
    await enqueueInbox(kb.bundle.root, "My name is Norm.");
    const runner = vi.fn(async () => ({ ok: false, status: "failed", error: "Mutation wrote no files." }));
    const report = await runDream(kb, {}, runner as never);
    expect(report.ran).toBe(true);
    expect(report.ok).toBe(false);
    expect(await listInbox(kb.bundle.root)).toHaveLength(1);
  });

  it("reports owed work for leftover inbox or orphans, not a healthy quiet graph", async () => {
    await kb.writeConcept("/a.md", { type: "T", title: "Alpha topic", description: "first subject" }, "See [B](/b.md).", "add a");
    await kb.writeConcept("/b.md", { type: "T", title: "Beta subject", description: "second matter" }, "See [A](/a.md).", "add b");
    expect(await dreamHasOwedWork(kb)).toBe(false);
    await enqueueInbox(kb.bundle.root, "My name is Norm.");
    expect(await dreamHasOwedWork(kb)).toBe(true);
  });

  it("files inbox only when notes are waiting, even if orphans exist", async () => {
    await kb.writeConcept("/hub.md", { type: "T", title: "Central hub", description: "main entry" }, "core", "add");
    await kb.writeConcept("/stray.md", { type: "T", title: "Stray note", description: "unconnected detail" }, "alone", "add");
    await enqueueInbox(kb.bundle.root, "My name is Norm.");
    const runner = vi.fn(async () => ({
      ok: true,
      result: { summary: "filed inbox", filesChanged: ["/people/norm.md"], steps: 2, traceId: "t" },
    }));
    await runDream(kb, {}, runner as never);
    const instruction = runner.mock.calls[0][1] as unknown as string;
    expect(instruction).toContain("INBOX");
    expect(instruction).not.toContain("ORPHANED CONCEPTS");
  });

  it("feeds kind=update inbox notes into the dream instruction", async () => {
    await kb.writeConcept("/a.md", { type: "T", title: "Alpha topic", description: "first subject" }, "See [B](/b.md).", "add a");
    await kb.writeConcept("/b.md", { type: "T", title: "Beta subject", description: "second matter" }, "See [A](/a.md).", "add b");
    await enqueueInbox(kb.bundle.root, "Rename Alpha topic to Alpha overview.", undefined, "update");
    const runner = vi.fn(async () => ({
      ok: true,
      result: { summary: "patched a", filesChanged: ["/a.md"], steps: 2, traceId: "t" },
    }));
    await runDream(kb, {}, runner as never);
    const instruction = runner.mock.calls[0][1] as unknown as string;
    expect(instruction).toContain('kind="update"');
    expect(instruction).toContain("Rename Alpha topic to Alpha overview.");
    expect(instruction).toContain("append_body");
    expect(await listInbox(kb.bundle.root)).toEqual([]);
  });

  it("dreams when there are orphans, feeding them into the instruction", async () => {
    await kb.writeConcept("/hub.md", { type: "T", title: "Central hub", description: "main entry" }, "core", "add");
    await kb.writeConcept("/stray.md", { type: "T", title: "Stray note", description: "unconnected detail" }, "alone", "add");
    const runner = vi.fn(async () => ({ summary: "wired stray into hub", filesChanged: ["/hub.md"], steps: 3, traceId: "t" }));
    const report = await runDream(kb, {}, runner as never);
    expect(report.ran).toBe(true);
    expect(report.summary).toBe("wired stray into hub");
    const instruction = runner.mock.calls[0][1] as unknown as string;
    expect(instruction).toContain("DREAM");
    expect(instruction).toContain("/stray.md");
  });

  it("normalizes the PR#5 MutationOutcome shape too", async () => {
    await kb.writeConcept("/only.md", { type: "T", title: "Only one", description: "solo" }, "x", "add");
    const runner = vi.fn(async () => ({ ok: true, result: { summary: "done", filesChanged: ["/only.md"], steps: 1, traceId: "t" } }));
    const report = await runDream(kb, {}, runner as never);
    expect(report.ran).toBe(true);
    expect(report.summary).toBe("done");
    expect(report.filesChanged).toEqual(["/only.md"]);
  });
});

describe("oversizedConcepts", () => {
  it("flags many-sectioned or very long bodies, not small concepts", async () => {
    const fatBody = Array.from({ length: 7 }, (_, i) => `# Topic ${i}\n\ncontent for topic ${i}`).join("\n\n");
    await kb.writeConcept("/people/fat.md", { type: "Person", title: "Fat Profile", description: "overgrown" }, fatBody, "add");
    await kb.writeConcept("/facts/tiny.md", { type: "Fact", title: "Tiny", description: "small" }, "one line", "add");

    const fat = await oversizedConcepts(kb);
    expect(fat.map((f) => f.path)).toEqual(["/people/fat.md"]);
    expect(fat[0].sections).toBeGreaterThanOrEqual(6);
  });

  it("feeds the split instruction into the dream (hub kept, path preserved)", async () => {
    const fatBody = Array.from({ length: 7 }, (_, i) => `# Topic ${i}\n\ncontent ${i}`).join("\n\n");
    await kb.writeConcept("/people/fat.md", { type: "Person", title: "Fat", description: "big" }, fatBody, "add");
    // Link it both ways with a friend so no orphan/broken signals muddy the test.
    await kb.patchConcept("/people/fat.md", { replaceSection: { heading: "Topic 0", content: "see [Friend](/facts/friend.md)" } }, "link");
    await kb.writeConcept("/facts/friend.md", { type: "Fact", title: "Friend", description: "companion" }, "see [Fat](/people/fat.md)", "add");

    const runner = vi.fn(async () => ({ summary: "split", filesChanged: ["/people/fat.md"], steps: 4, traceId: "t" }));
    const report = await runDream(kb, {}, runner as never);
    expect(report.ran).toBe(true);
    const instruction = runner.mock.calls[0][1] as unknown as string;
    expect(instruction).toContain("OVERSIZED CONCEPTS");
    expect(instruction).toContain("/people/fat.md");
    expect(instruction).toContain("NEVER delete or rename the original path");
  });
});
