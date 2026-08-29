import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  KnowledgeBase,
  LOCKED_MESSAGE,
  countInbox,
  enqueueInbox,
  isDreamBusy,
  isPrivatePath,
  remapToPrivatePath,
  runClerk,
  runMutation,
  runQueryCached,
  unlockPrivateBox,
  type MutationOutcome,
} from "@understory/core";
import { buildSeedMemory, seedInstructions } from "./seed.js";

/**
 * memory_add / memory_update enqueue `.inbox/`. The mail clerk (no LLM)
 * appends hinted adds onto existing paths. The stacks librarian dreams the
 * rest. Query and maintain still run at the desk.
 *
 * Seed memory: a session-start overview of what the KB contains, injected via
 * BOTH channels that reach the client LLM — the initialize `instructions`
 * field (standards channel) and the memory_query tool description (universal
 * fallback; every tool-calling client loads descriptions). Without it the
 * client model has no signal that memory might hold an answer.
 */
export async function buildMcpServer(kb: KnowledgeBase): Promise<McpServer> {
  // Seed generation must never prevent the server from starting — a missing
  // or empty bundle root degrades to a minimal seed, not a crash.
  const seed = await buildSeedMemory(kb).catch((err: Error) => {
    console.error(`[understory] seed generation failed: ${err.message}`);
    return "(memory overview unavailable — the bundle may be empty or unreadable; memory_status can diagnose)";
  });

  const queryDescription = (s: string) =>
    `Ask a natural-language question. An internal agent searches the OKF knowledge base, ` +
    `reads relevant concepts, and answers with cited bundle paths.\n\n` +
    `CURRENT MEMORY OVERVIEW:\n${s}`;

  const server = new McpServer(
    { name: "understory", version: "0.1.0" },
    { instructions: seedInstructions(seed) }
  );

  const queryTool = server.registerTool(
    "memory_query",
    {
      title: "Query the knowledge base",
      description: queryDescription(seed),
      inputSchema: {
        question: z.string().describe("The question to answer"),
        private_key: z
          .string()
          .optional()
          .describe("Unlock the private box for this query. Wrong or missing key: Locked."),
      },
    },
    async ({ question, private_key }) => {
      if (await isDreamBusy()) {
        return {
          content: [
            {
              type: "text",
              text: "Librarian is napping (stacks dream). Wait; retry when the dream finishes. Do not stack queries.",
            },
          ],
        };
      }
      if (private_key !== undefined && !unlockPrivateBox(private_key)) {
        return { content: [{ type: "text", text: LOCKED_MESSAGE }] };
      }
      const includePrivate = private_key !== undefined;
      const { answer, source } = await runQueryCached(kb, question, { includePrivate });
      const marker = source === "cache" ? "\n\n(cached answer)" : source === "hot" ? "\n\n(hot memory)" : "";
      return {
        content: [{ type: "text", text: `${answer}${marker}` }],
      };
    }
  );

  /**
   * Re-derive the seed after a mutation and push it into memory_query's
   * description; RegisteredTool.update() emits tools/list_changed so
   * long-lived (stdio) sessions see the fresh overview. Best-effort — a
   * refresh failure must never fail the mutation that triggered it.
   * (Instructions can't be updated mid-session; they refresh per session.)
   */
  const refreshSeed = async () => {
    try {
      const fresh = await buildSeedMemory(kb);
      queryTool.update({ description: queryDescription(fresh) });
    } catch (err) {
      console.error(`[understory] seed refresh failed: ${(err as Error).message}`);
    }
  };

  const mutationOutcomeResponse = (outcome: MutationOutcome) => {
    if (outcome.ok) {
      const { summary, filesChanged } = outcome.result;
      if (filesChanged.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                "Mutation failed: Mutation wrote no files. The model did not call write_concept or patch_concept. A text LOG SUMMARY is not a write.",
            },
          ],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `${summary}\n\nFiles changed:\n${filesChanged.map((f) => `- ${f}`).join("\n")}`,
          },
        ],
      };
    }
    if (outcome.status === "partial") {
      return {
        content: [
          {
            type: "text" as const,
            text: `⚠ Partial mutation: ${outcome.filesChanged.length} file(s) written before failure.\nFiles: ${outcome.filesChanged.join(", ")}\nError: ${outcome.error}`,
          },
        ],
      };
    }
    return {
      content: [{ type: "text" as const, text: `Mutation failed: ${outcome.error}` }],
      isError: true,
    };
  };

  server.registerTool(
    "memory_add",
    {
      title: "Add knowledge",
      description:
        "Record free-form knowledge. Dropped in the mailbox. The mail clerk appends immediately if suggested_path already exists (no LLM). Otherwise it waits for the clerk sweep or the stacks dream. Set private=true and private_key to file into the locked box.",
      inputSchema: {
        content: z.string().describe("The knowledge to record, in any prose form"),
        suggested_path: z
          .string()
          .optional()
          .describe('Optional bundle path hint, e.g. "/apis/payments.md"'),
        private: z
          .boolean()
          .optional()
          .describe("File into /.private/. Requires private_key. The dream never sees this note."),
        private_key: z
          .string()
          .optional()
          .describe("Unlock the private box to write. Wrong or missing key: Locked."),
      },
    },
    async ({ content, suggested_path, private: privateNote, private_key }) => {
      const wantPrivate = privateNote === true || (suggested_path != null && isPrivatePath(suggested_path));
      if (wantPrivate) {
        if (!unlockPrivateBox(private_key)) {
          return { content: [{ type: "text" as const, text: LOCKED_MESSAGE }] };
        }
        const dest = remapToPrivatePath(suggested_path);
        const note = await enqueueInbox(kb.bundle.root, content, dest, "add", { private: true });
        const clerk = await runClerk(kb, [note]);
        const pending = await countInbox(kb.bundle.root);
        await refreshSeed();
        const path = clerk.filesChanged[0] ?? dest;
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Filed by mail clerk into the private box (no LLM).\n` +
                `id: ${note.id}\n` +
                `path: ${path}\n` +
                `pending: ${pending}`,
            },
          ],
        };
      }
      const note = await enqueueInbox(kb.bundle.root, content, suggested_path);
      const clerk = await runClerk(kb, [note]);
      const pending = await countInbox(kb.bundle.root);
      await refreshSeed();
      if (clerk.filed.includes(note.id)) {
        const path = suggested_path ?? clerk.filesChanged[0] ?? "";
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Filed by mail clerk (append, no LLM).\n` +
                `id: ${note.id}\n` +
                (path ? `path: ${path}\n` : "") +
                `pending: ${pending}`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Queued for librarian dream (clerk could not file).\n` +
              `id: ${note.id}\n` +
              `pending: ${pending}\n` +
              (suggested_path ? `suggested_path: ${suggested_path}\n` : "") +
              `Reason: ${clerk.skipped[0]?.reason ?? "unknown"}. memory_status.inboxPending is the count.`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "memory_update",
    {
      title: "Update knowledge",
      description:
        "Queue a change to existing knowledge (correct a fact, deprecate a concept, restructure). Returns immediately. A later dream pass locates the concepts and applies the edit. Not applied yet.",
      inputSchema: {
        instruction: z.string().describe("What to change, in natural language"),
      },
    },
    async ({ instruction }) => {
      const note = await enqueueInbox(kb.bundle.root, instruction, undefined, "update");
      const pending = await countInbox(kb.bundle.root);
      await refreshSeed();
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Queued for dream (not applied yet).\n` +
              `id: ${note.id}\n` +
              `kind: update\n` +
              `pending: ${pending}\n` +
              `Dream will apply inbox updates with patch_concept. memory_status.inboxPending is the count.`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "memory_status",
    {
      title: "Knowledge base status",
      description:
        "Deterministic (no LLM): bundle statistics and OKF conformance report.",
      inputSchema: {},
    },
    async () => {
      const [report, lint, types, inboxPending] = await Promise.all([
        kb.validate(),
        kb.lint(),
        kb.listTypes(),
        countInbox(kb.bundle.root),
      ]);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                conformant: report.conformant,
                concepts: report.conceptCount,
                directories: report.directoryCount,
                inboxPending,
                types,
                errors: report.issues.filter((i) => i.severity === "error"),
                warnings: report.issues.filter((i) => i.severity === "warning").length,
                graph: {
                  links: lint.linkCount,
                  orphans: lint.orphans.length,
                  brokenLinks: lint.brokenLinks.length,
                  healthy: lint.healthy,
                },
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "memory_maintain",
    {
      title: "Maintain / repair memory",
      description:
        "Health-check and repair the knowledge graph: an internal agent wires orphaned concepts (nothing links to them) into related concepts and fixes broken links. Run periodically to counter drift. No-op when the graph is already healthy.",
      inputSchema: {},
    },
    async () => {
      if (await isDreamBusy()) {
        return {
          content: [
            {
              type: "text",
              text: "Librarian is napping (stacks dream). Wait; retry when the dream finishes.",
            },
          ],
        };
      }
      const before = await kb.lint();
      if (before.healthy) {
        return {
          content: [
            {
              type: "text",
              text: `Memory is healthy — ${before.conceptCount} concepts, ${before.linkCount} links, no orphans, no broken links. Nothing to repair.`,
            },
          ],
        };
      }

      const orphanList =
        before.orphans.map((o) => `- ${o.path}${o.title ? ` (${o.title})` : ""}`).join("\n") ||
        "(none)";
      const brokenList =
        before.brokenLinks.map((b) => `- ${b.path} → ${b.target} (missing)`).join("\n") ||
        "(none)";
      const instruction =
        `Repair the knowledge graph. This is a maintenance task — use the write tools.\n\n` +
        `ORPHANED CONCEPTS (no other concept links to them). For each, read it and the ` +
        `concepts it relates to, then wire it in: patch a genuinely related concept to ` +
        `reference it, and/or add outbound links from it to related concepts. Do NOT ` +
        `invent relationships that don't exist — if an orphan genuinely relates to ` +
        `nothing, leave it.\n${orphanList}\n\n` +
        `BROKEN LINKS (target does not exist). Fix the path if the target was renamed/moved, ` +
        `or remove the link if the target is gone.\n${brokenList}\n\n` +
        `Follow the enrich / link-both-ways rules. Read concepts before editing.`;

      const outcome = await runMutation(kb, instruction);
      await refreshSeed();
      if (!outcome.ok) return mutationOutcomeResponse(outcome);
      const { summary, filesChanged } = outcome.result;
      const after = await kb.lint();
      return {
        content: [
          {
            type: "text",
            text:
              `${summary}\n\n` +
              `Graph health: orphans ${before.orphans.length} → ${after.orphans.length}, ` +
              `broken links ${before.brokenLinks.length} → ${after.brokenLinks.length}.\n` +
              `Files changed:\n${filesChanged.map((f) => `- ${f}`).join("\n") || "- none"}`,
          },
        ],
      };
    }
  );

  return server;
}
