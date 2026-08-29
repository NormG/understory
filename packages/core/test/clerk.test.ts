import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeBase } from "../src/okf/index.js";
import { enqueueInbox, listInbox } from "../src/agent/inbox.js";
import { runClerk } from "../src/agent/clerk.js";

let root: string;
let kb: KnowledgeBase;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-clerk-"));
  kb = new KnowledgeBase(root);
  await kb.writeConcept(
    "/people/norm.md",
    { type: "Person", title: "Norm" },
    "Norm operates the librarian.",
    "seed"
  );
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("runClerk", () => {
  it("appends an add note onto an existing suggested_path and archives it", async () => {
    const note = await enqueueInbox(root, "The user of this memory is Norm.", "/people/norm.md");
    const report = await runClerk(kb, [note]);
    expect(report.filed).toEqual([note.id]);
    expect(report.filesChanged).toEqual(["/people/norm.md"]);
    expect(await listInbox(root)).toEqual([]);
    const body = (await kb.readConcept("/people/norm.md")).body;
    expect(body).toContain("Norm operates the librarian.");
    expect(body).toContain("The user of this memory is Norm.");
  });

  it("leaves unhinted adds, missing paths, and updates for the librarian", async () => {
    const unhinted = await enqueueInbox(root, "A stray fact.");
    const missing = await enqueueInbox(root, "New topic.", "/topics/missing.md");
    const update = await enqueueInbox(root, "Fix the title.", "/people/norm.md", "update");
    const report = await runClerk(kb, [unhinted, missing, update]);
    expect(report.filed).toEqual([]);
    expect(report.skipped.map((s) => s.reason).sort()).toEqual([
      "kind=update",
      "no suggested_path",
      "path does not exist",
    ]);
    expect(await listInbox(root)).toHaveLength(3);
    expect((await kb.readConcept("/people/norm.md")).body).toContain("Norm operates the librarian.");
  });

  it("files a private note into /.private without leaving it for the dream", async () => {
    const note = await enqueueInbox(root, "box-secret", "/people/norm.md", "add", { private: true });
    const report = await runClerk(kb, [note]);
    expect(report.filed).toEqual([note.id]);
    expect(report.filesChanged).toEqual(["/.private/people/norm.md"]);
    expect(await listInbox(root)).toEqual([]);
    const hidden = await kb.readConcept("/.private/people/norm.md", { includePrivate: true });
    expect(hidden.body).toContain("box-secret");
    const publicBody = (await kb.readConcept("/people/norm.md")).body;
    expect(publicBody).not.toContain("box-secret");
    const log = await fs.readFile(path.join(root, "log.md"), "utf-8");
    expect(log).toContain("Filed a private inbox note.");
    expect(log).not.toContain("box-secret");
  });

  it("archives a duplicate add without appending twice", async () => {
    const first = await enqueueInbox(root, "The user of this memory is Norm.", "/people/norm.md");
    await runClerk(kb, [first]);
    const second = await enqueueInbox(root, "The user of this memory is Norm.", "/people/norm.md");
    const report = await runClerk(kb, [second]);
    expect(report.filed).toEqual([second.id]);
    expect(report.filesChanged).toEqual([]);
    const body = (await kb.readConcept("/people/norm.md")).body;
    expect(body.split("The user of this memory is Norm.").length - 1).toBe(1);
  });
});
