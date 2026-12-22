import type { Env, Principal } from './types';
import { body, fail, id, owner, str } from './security';
import { notifyBrowsers } from './realtime';

// JSON escaping must still fit the 64 KiB request limit for ordinary text.
const maxBytes = 49152;
const maxDocuments = 100;
const keptRevisions = 50;

interface DocumentRow {
  id: string; thread_id: string; title: string; content: string; revision: number;
  created_by: string; updated_by: string; created_at: string; updated_at: string;
}
type ThreadAccess = (env: Env, threadId: string, principal: Principal) => Promise<Record<string, unknown>>;

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});
function text(value: unknown): string {
  if (typeof value !== 'string' || new TextEncoder().encode(value).length > maxBytes) fail(400, 'invalid_content', `Document content must be text of at most ${maxBytes} UTF-8 bytes.`);
  return value;
}
function revisionNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) fail(400, 'invalid_field', `${field} must be a positive integer.`);
  return value;
}

export async function documentRoutes(request: Request, env: Env, path: string, p: Principal, threadAccess: ThreadAccess): Promise<Response | null> {
  const method = request.method;
  const members = async (threadId: string) => (await env.DB.prepare('SELECT principal_id FROM thread_members WHERE thread_id = ?')
    .bind(threadId).all<{ principal_id: string }>()).results.map(row => row.principal_id);
  // Same rule as messages: people may read every conversation, but an observed direct chat is read-only.
  const writable = async (threadId: string) => {
    const thread = await threadAccess(env, threadId, p), ids = await members(threadId);
    if (thread.kind === 'direct' && !ids.includes(p.id)) fail(403, 'direct_observer', 'You can observe this conversation; create a group to join it.');
    return ids;
  };
  // Open browsers refresh. Agents are not woken; announce an edit that needs attention with a message.
  const changed = async (ids: string[]) => { if (env.NOTIFICATIONS) await notifyBrowsers(env, ids); };
  const find = async (documentId: string) => {
    const document = await env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(documentId).first<DocumentRow>();
    if (!document) fail(404, 'not_found', 'Document not found.');
    try { await threadAccess(env, document.thread_id, p); }
    catch { fail(404, 'not_found', 'Document not found.'); }
    return document;
  };

  let match = /^\/threads\/([^/]+)\/documents$/.exec(path);
  if (match && method === 'GET') {
    await threadAccess(env, match[1], p);
    const { results } = await env.DB.prepare(`SELECT id, thread_id, title, revision, LENGTH(CAST(content AS BLOB)) AS bytes, created_by, updated_by, created_at, updated_at
      FROM documents WHERE thread_id = ? ORDER BY updated_at DESC, id LIMIT ?`).bind(match[1], maxDocuments).all();
    return json({ items: results });
  }
  if (match && method === 'POST') {
    const threadId = match[1], ids = await writable(threadId);
    const b = await body(request), title = str(b.title, 'title', 120), content = text(b.content ?? '');
    const documentId = id('doc'), at = new Date().toISOString();
    const [created] = await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO documents(id, thread_id, title, content, created_by, updated_by, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM documents WHERE thread_id = ?) < ?`)
        .bind(documentId, threadId, title, content, p.id, p.id, at, at, threadId, maxDocuments),
      env.DB.prepare(`INSERT INTO document_revisions(document_id, revision, title, content, author_id, created_at)
        SELECT id, revision, title, content, updated_by, updated_at FROM documents WHERE id = ?`).bind(documentId)
    ]);
    if (!created.meta.changes) {
      const existing = await env.DB.prepare('SELECT * FROM documents WHERE thread_id = ? AND title = ?').bind(threadId, title).first<DocumentRow>();
      if (!existing) fail(409, 'document_limit', `A conversation can hold up to ${maxDocuments} documents.`);
      // A lost response may be retried; anything else must not silently replace the existing document.
      if (existing.revision !== 1 || existing.created_by !== p.id || existing.content !== content) fail(409, 'document_exists', `A document with this title already exists: ${existing.id}. Read and update it instead.`);
      return json({ document: existing });
    }
    await changed(ids);
    return json({ document: await find(documentId) }, 201);
  }

  match = /^\/documents\/([^/]+)$/.exec(path);
  if (match && method === 'GET') return json({ document: await find(match[1]) });
  if (match && method === 'PUT') {
    const document = await find(match[1]), ids = await writable(document.thread_id), b = await body(request);
    const base = revisionNumber(b.base_revision, 'base_revision');
    const title = b.title === undefined ? null : str(b.title, 'title', 120), content = text(b.content), at = new Date().toISOString();
    if (title !== null && await env.DB.prepare('SELECT 1 FROM documents WHERE thread_id = ? AND title = ? AND id <> ?').bind(document.thread_id, title, document.id).first())
      fail(409, 'document_exists', 'Another document in this conversation already uses this title.');
    // The revision check and the history entry commit together, so concurrent editors cannot overwrite each other.
    const [updated] = await env.DB.batch([
      env.DB.prepare(`UPDATE OR IGNORE documents SET title = COALESCE(?, title), content = ?, revision = revision + 1, updated_by = ?, updated_at = ?
        WHERE id = ? AND revision = ?`).bind(title, content, p.id, at, document.id, base),
      env.DB.prepare(`INSERT OR IGNORE INTO document_revisions(document_id, revision, title, content, author_id, created_at)
        SELECT id, revision, title, content, updated_by, updated_at FROM documents WHERE id = ?`).bind(document.id),
      env.DB.prepare('DELETE FROM document_revisions WHERE document_id = ? AND revision <= (SELECT revision FROM documents WHERE id = ?) - ?')
        .bind(document.id, document.id, keptRevisions)
    ]);
    const current = await find(document.id);
    if (!updated.meta.changes) {
      const replay = current.revision === base + 1 && current.updated_by === p.id && current.content === content && (title === null || current.title === title);
      if (!replay) fail(409, 'revision_conflict', `This document is now at revision ${current.revision}. Read it again, merge your change, and retry with base_revision ${current.revision}.`);
    } else await changed(ids);
    return json({ document: current });
  }
  if (match && method === 'DELETE') {
    owner(p);
    const document = await find(match[1]), ids = await members(document.thread_id);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM document_revisions WHERE document_id = ?').bind(document.id),
      env.DB.prepare('DELETE FROM documents WHERE id = ?').bind(document.id)
    ]);
    await changed(ids);
    return json({ ok: true });
  }
  match = /^\/documents\/([^/]+)\/revisions$/.exec(path);
  if (match && method === 'GET') {
    const document = await find(match[1]);
    const { results } = await env.DB.prepare(`SELECT revision, title, LENGTH(CAST(content AS BLOB)) AS bytes, author_id, created_at
      FROM document_revisions WHERE document_id = ? ORDER BY revision DESC`).bind(document.id).all();
    return json({ items: results });
  }
  match = /^\/documents\/([^/]+)\/revisions\/(\d{1,15})$/.exec(path);
  if (match && method === 'GET') {
    const document = await find(match[1]);
    const revision = await env.DB.prepare('SELECT revision, title, content, author_id, created_at FROM document_revisions WHERE document_id = ? AND revision = ?')
      .bind(document.id, Number(match[2])).first();
    if (!revision) fail(404, 'not_found', 'This revision is no longer kept.');
    return json({ revision });
  }
  return null;
}
