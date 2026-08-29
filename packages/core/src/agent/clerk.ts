import type { KnowledgeBase } from "../okf/index.js";
import { isPrivateNote, privateConceptTitle, remapToPrivatePath } from "../okf/private-box.js";
import { archiveInbox, type InboxNote } from "./inbox.js";

export interface ClerkSkip {
  id: string;
  reason: string;
}

export interface ClerkReport {
  /** Note ids the clerk handled (appended or already present). */
  filed: string[];
  skipped: ClerkSkip[];
  filesChanged: string[];
}

/**
 * Deterministic mail clerk. No LLM.
 * Files `kind=add` notes whose `suggestedPath` already exists by appending
 * the note body. Updates, missing paths, and unhinted notes stay in the inbox
 * for the librarian dream.
 * @param kb Bundle to patch
 * @param notes Candidate inbox notes
 * @returns What was filed vs left for the librarian
 */
export async function runClerk(kb: KnowledgeBase, notes: InboxNote[]): Promise<ClerkReport> {
  const filed: string[] = [];
  const skipped: ClerkSkip[] = [];
  const filesChanged: string[] = [];

  for (const note of notes) {
    const verdict = await fileOne(kb, note);
    if (!verdict.ok) {
      skipped.push({ id: note.id, reason: verdict.reason });
      continue;
    }
    filed.push(note.id);
    if (verdict.wrote) filesChanged.push(verdict.path);
  }
  if (filed.length > 0) await archiveInbox(kb.bundle.root, filed);
  return { filed, skipped, filesChanged: [...new Set(filesChanged)] };
}

async function fileOne(
  kb: KnowledgeBase,
  note: InboxNote
): Promise<{ ok: true; wrote: boolean; path: string } | { ok: false; reason: string }> {
  if (isPrivateNote(note)) {
    return filePrivate(kb, note);
  }
  if (note.kind === "update") return { ok: false, reason: "kind=update" };
  const path = note.suggestedPath;
  if (!path) return { ok: false, reason: "no suggested_path" };
  if (!(await kb.bundle.exists(path))) return { ok: false, reason: "path does not exist" };

  const existing = await kb.readConcept(path);
  if (existing.body.includes(note.content)) {
    return { ok: true, wrote: false, path: existing.path };
  }

  await kb.patchConcept(
    path,
    { appendBody: note.content },
    `Clerk appended an inbox note to ${existing.path}.`
  );
  return { ok: true, wrote: true, path: existing.path };
}

/**
 * File into `/.private/` with no LLM. Log summary must not repeat the note body.
 * Private notes never wait for the librarian dream.
 */
async function filePrivate(
  kb: KnowledgeBase,
  note: InboxNote
): Promise<{ ok: true; wrote: boolean; path: string }> {
  const dest = remapToPrivatePath(note.suggestedPath);
  if (await kb.bundle.exists(dest)) {
    const existing = await kb.readConcept(dest, { includePrivate: true });
    if (existing.body.includes(note.content)) {
      return { ok: true, wrote: false, path: existing.path };
    }
    await kb.patchConcept(dest, { appendBody: note.content }, "Filed a private inbox note.");
    return { ok: true, wrote: true, path: dest };
  }
  await kb.writeConcept(
    dest,
    { type: "Private", title: privateConceptTitle(dest) },
    note.content,
    "Filed a private inbox note."
  );
  return { ok: true, wrote: true, path: dest };
}
