import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { KnowledgeBase } from "../src/okf/index.js";
import { buildWriteTools } from "../src/agent/tools.js";

let root: string;
let kb: KnowledgeBase;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-tools-"));
  kb = new KnowledgeBase(root);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("write_concept", () => {
  it("creates a new path and refuses to overwrite an existing one", async () => {
    await kb.writeConcept("/people/norm.md", { type: "Person", title: "Norm" }, "keep this body", "seed");
    const files = new Set<string>();
    const tools = buildWriteTools(kb, files);
    const created = await tools.write_concept.execute!(
      {
        path: "/skills/new.md",
        frontmatter: { type: "Skill", title: "New" },
        body: "fresh",
        log_summary: "Added [New](/skills/new.md).",
      },
      { toolCallId: "t1", messages: [] }
    );
    expect(created).toEqual({ written: "/skills/new.md" });
    expect([...files]).toEqual(["/skills/new.md"]);

    const refused = await tools.write_concept.execute!(
      {
        path: "/people/norm.md",
        frontmatter: { type: "Person", title: "Norm" },
        body: "clobber",
        log_summary: "Overwrote Norm.",
      },
      { toolCallId: "t2", messages: [] }
    );
    expect(refused).toMatchObject({ error: expect.stringContaining("already exists") });
    const still = await kb.readConcept("/people/norm.md");
    expect(still.body).toContain("keep this body");
    expect(still.body).not.toContain("clobber");
    expect(files.has("/people/norm.md")).toBe(false);
  });
});

describe("patch_concept", () => {
  it("appends prose and leaves the original body in place", async () => {
    await kb.writeConcept("/people/norm.md", { type: "Person", title: "Norm" }, "keep this body", "seed");
    const files = new Set<string>();
    const tools = buildWriteTools(kb, files);
    const result = await tools.patch_concept.execute!(
      {
        path: "/people/norm.md",
        append_body: "The user of this memory is Norm.",
        log_summary: "Noted that the user is Norm.",
      },
      { toolCallId: "t3", messages: [] }
    );
    expect(result).toEqual({ patched: "/people/norm.md" });
    const patched = await kb.readConcept("/people/norm.md");
    expect(patched.body).toContain("keep this body");
    expect(patched.body).toContain("The user of this memory is Norm.");
  });
});
