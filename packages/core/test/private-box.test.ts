import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeBase } from "../src/okf/index.js";
import {
  BundleError,
  LOCKED_MESSAGE,
  isPrivatePath,
  remapToPrivatePath,
  unlockPrivateBox,
} from "../src/okf/index.js";

describe("private box helpers", () => {
  it("detects /.private paths only", () => {
    expect(isPrivatePath("/.private/notes.md")).toBe(true);
    expect(isPrivatePath("/.private")).toBe(true);
    expect(isPrivatePath("/people/norm.md")).toBe(false);
    expect(isPrivatePath("/private/notes.md")).toBe(false);
  });

  it("remaps public hints under /.private/", () => {
    expect(remapToPrivatePath()).toBe("/.private/notes.md");
    expect(remapToPrivatePath("/people/norm.md")).toBe("/.private/people/norm.md");
    expect(remapToPrivatePath("/.private/keep.md")).toBe("/.private/keep.md");
  });

  it("unlocks only when the configured key matches", () => {
    const env = { UNDERSTORY_PRIVATE_BOX_KEY: "test-key" };
    expect(unlockPrivateBox("test-key", env)).toBe(true);
    expect(unlockPrivateBox("wrong", env)).toBe(false);
    expect(unlockPrivateBox(undefined, env)).toBe(false);
    expect(unlockPrivateBox("test-key", {})).toBe(false);
  });
});

describe("private box bundle visibility", () => {
  let root: string;
  let kb: KnowledgeBase;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-box-"));
    kb = new KnowledgeBase(root);
    await kb.writeConcept("/people/norm.md", { type: "Person", title: "Norm" }, "public", "seed");
    await kb.writeConcept(
      "/.private/notes.md",
      { type: "Private", title: "notes" },
      "secret-body",
      "Filed a private inbox note."
    );
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("hides .private from public list, search, and read", async () => {
    const paths = await kb.bundle.listConceptPaths();
    expect(paths).toEqual(["/people/norm.md"]);
    const hits = await kb.search("secret-body");
    expect(hits).toEqual([]);
    await expect(kb.readConcept("/.private/notes.md")).rejects.toMatchObject({
      code: "PRIVATE_LOCKED",
      message: LOCKED_MESSAGE,
    });
    await expect(kb.readConcept("/.private/notes.md")).rejects.toBeInstanceOf(BundleError);
  });

  it("shows .private when includePrivate is set", async () => {
    const paths = await kb.bundle.listConceptPaths("/", { includePrivate: true });
    expect(paths).toContain("/.private/notes.md");
    expect(paths).toContain("/people/norm.md");
    const hits = await kb.search("secret-body", { includePrivate: true });
    expect(hits.map((h) => h.path)).toContain("/.private/notes.md");
    const concept = await kb.readConcept("/.private/notes.md", { includePrivate: true });
    expect(concept.body).toContain("secret-body");
  });

  it("does not list .private on the public root index", async () => {
    const index = await fs.readFile(path.join(root, "index.md"), "utf-8");
    expect(index).not.toContain(".private");
    expect(index).toContain("people/");
  });
});
