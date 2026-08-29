import { promises as fs } from "node:fs";
import path from "node:path";

/** Queued work waiting for a dream: new knowledge (`add`) or a correction (`update`). */
export type InboxKind = "add" | "update";

export interface InboxNote {
  id: string;
  queuedAt: string;
  kind: InboxKind;
  content: string;
  suggestedPath?: string;
  /** File into `/.private/` via the clerk. Dream must not see these notes. */
  private?: boolean;
}

function normalizeKind(raw: unknown): InboxKind {
  return raw === "update" ? "update" : "add";
}

/** Dot-directory: OKF walkers skip names starting with `.`. */
export const INBOX_DIR = ".inbox";
const DONE_DIR = "done";
/** Cap so one dream generate can finish before the HTTP timeout. */
export const MAX_NOTES_PER_DREAM = 3;
const MAX_NOTE_CHARS = 1500;

function inboxDir(bundleRoot: string): string {
  return path.join(bundleRoot, INBOX_DIR);
}

function notePath(bundleRoot: string, id: string): string {
  return path.join(inboxDir(bundleRoot), `${id}.json`);
}

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Append a note to the durable inbox. No LLM. The next dream persists it.
 * @param bundleRoot OKF bundle root
 * @param content Free-form knowledge (`add`) or a change instruction (`update`)
 * @param suggestedPath Optional concept path hint (`add` only)
 * @param kind `add` (default) or `update`
 */
export async function enqueueInbox(
  bundleRoot: string,
  content: string,
  suggestedPath?: string,
  kind: InboxKind = "add",
  flags?: { private?: boolean }
): Promise<InboxNote> {
  const trimmed = content.trim();
  if (!trimmed) throw new Error("inbox content is empty");
  const note: InboxNote = {
    id: newId(),
    queuedAt: new Date().toISOString(),
    kind,
    content: trimmed,
    ...(suggestedPath ? { suggestedPath } : {}),
    ...(flags?.private ? { private: true } : {}),
  };
  const dir = inboxDir(bundleRoot);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(notePath(bundleRoot, note.id), JSON.stringify(note, null, 2), "utf-8");
  return note;
}

/**
 * Pending notes, oldest first. Caps at MAX_NOTES_PER_DREAM for a dream batch.
 * @param bundleRoot OKF bundle root
 * @param limit Max notes to return
 */
export async function listInbox(bundleRoot: string, limit = MAX_NOTES_PER_DREAM): Promise<InboxNote[]> {
  let files: string[];
  try {
    files = (await fs.readdir(inboxDir(bundleRoot))).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const notes: InboxNote[] = [];
  for (const f of files) {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(inboxDir(bundleRoot), f), "utf-8")) as InboxNote;
      if (raw && typeof raw.id === "string" && typeof raw.content === "string") {
        notes.push({
          ...raw,
          kind: normalizeKind(raw.kind),
          ...(raw.private === true ? { private: true } : {}),
        });
      }
    } catch {
      // Skip unreadable notes; they stay on disk for a human.
    }
  }
  notes.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.id.localeCompare(b.id));
  return notes.slice(0, limit);
}

/** Count of pending inbox JSON files (not capped). */
export async function countInbox(bundleRoot: string): Promise<number> {
  try {
    return (await fs.readdir(inboxDir(bundleRoot))).filter((f) => f.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

/**
 * Move persisted notes to `.inbox/done/`. Call only after a dream write succeeded.
 * @param bundleRoot OKF bundle root
 * @param ids Note ids to archive
 */
export async function archiveInbox(bundleRoot: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const done = path.join(inboxDir(bundleRoot), DONE_DIR);
  await fs.mkdir(done, { recursive: true });
  for (const id of ids) {
    const from = notePath(bundleRoot, id);
    const to = path.join(done, `${id}.json`);
    try {
      await fs.rename(from, to);
    } catch {
      // Already archived or missing — do not fail the dream.
    }
  }
}

/**
 * Dream-instruction block for queued notes.
 * @param notes Pending notes (already capped)
 */
export function formatInboxSignal(notes: InboxNote[]): string {
  const blocks = notes.map((n) => {
    const hint = n.suggestedPath ? ` suggested_path=${n.suggestedPath}` : "";
    const body =
      n.content.length > MAX_NOTE_CHARS ? `${n.content.slice(0, MAX_NOTE_CHARS)}…` : n.content;
    return `<note id="${n.id}" kind="${n.kind}"${hint}>\n${body}\n</note>`;
  });
  return (
    `INBOX (queued work, not yet applied). Process every note with the write tools. ` +
    `Do not leave a note unrecorded. Do not invent extra topics. ` +
    `kind=add: persist as knowledge (enrich an existing concept with patch_concept ` +
    `append_body, or write_concept only when the path is new). ` +
    `kind=update: a correction of EXISTING knowledge — search, read, then patch_concept ` +
    `(append_body to add, replace_text to correct a unique sentence, replace_section ` +
    `for a '# Heading'). write_concept on an existing path is refused. ` +
    `The old statement must not remain. Unrelated facts must stay. ` +
    `The system archives these notes only if a write tool ran.\n` +
    blocks.join("\n")
  );
}
