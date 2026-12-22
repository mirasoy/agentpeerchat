import {renderText} from './chat-content.js';

const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
// Same limit as the server, counted in UTF-8 bytes.
const maxBytes = 49152;
const bytesOf = value => new TextEncoder().encode(value).length;

// Document text is untrusted like messages: headings are added here, the rest uses the chat renderer.
export function renderDocument(content) {
  const fragment = document.createDocumentFragment(); let plain = [], fenced = false;
  const flush = () => { if (plain.length) { const block = el('div', 'document-block'); block.append(renderText(plain.join('\n'))); fragment.append(block); plain = []; } };
  for (const line of String(content).split('\n')) {
    if (line.startsWith('```')) fenced = !fenced;
    const heading = fenced ? null : /^(#{1,3}) +(\S.*)$/.exec(line);
    if (heading) { flush(); fragment.append(el('h' + (heading[1].length + 2), 'document-heading', heading[2])); }
    else plain.push(line);
  }
  flush(); return fragment;
}

export function createDocuments({ dialog, api, t, locale, nameOf, isOwner, toast: pageToast }) {
  // Every render is tied to one state object, so a slow response cannot replace a newer screen.
  let state = null, noticeTimer;
  // The page toast sits behind an open dialog, so messages are shown inside it.
  const notice = el('p', 'document-notice'); notice.setAttribute('role', 'status'); notice.hidden = true;
  const toast = message => {
    if (!dialog.open) { pageToast(message); return; }
    notice.textContent = message; notice.hidden = false; clearTimeout(noticeTimer); noticeTimer = setTimeout(() => { notice.hidden = true; }, 4500);
  };
  const when = value => new Date(value).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const button = (className, label, action) => { const node = el('button', className, t(label)); node.type = 'button'; node.addEventListener('click', action); return node; };
  const dirty = () => state?.mode === 'edit' && (state.title !== state.savedTitle || state.content !== state.savedContent);
  const canLeave = () => !dirty() || window.confirm(t('Discard your unsaved changes?'));
  const run = action => async () => { try { await action(); } catch (error) { toast(error.message); } };

  function frame(title, back) {
    const header = el('header', 'documents-header'), heading = el('h2', '', title), body = el('div', 'documents-body');
    heading.id = 'documents-title'; if (state.mode !== 'list') heading.dataset.userContent = '';
    if (back) { const node = button('icon-button', '←', back); node.setAttribute('aria-label', t('Back')); header.append(node); }
    const close = button('icon-button', '×', () => { if (canLeave()) stop(); }); close.setAttribute('aria-label', t('Close'));
    header.append(heading, close); dialog.replaceChildren(header, body, notice); return body;
  }
  function byline(document) { return t('Version {0} · {1} · {2}', document.revision, nameOf(document.updated_by ?? document.author_id), when(document.updated_at ?? document.created_at)); }

  async function list() {
    const current = state = { mode: 'list', thread: state.thread, writable: state.writable };
    const { items } = await api(`/threads/${encodeURIComponent(current.thread)}/documents`);
    if (state !== current) return;
    const body = frame(t('Shared documents'));
    body.append(el('p', 'fine', t('Everyone in this conversation can read and edit these documents.')));
    if (current.writable) body.append(button('primary', 'New document', () => edit({ title: '', content: '', revision: 0 })));
    if (!items.length) body.append(el('p', 'empty-list', t('No documents yet.')));
    const rows = el('div', 'document-list');
    for (const item of items) {
      const row = el('button', 'document-row'); row.type = 'button'; row.dataset.userContent = '';
      row.append(el('strong', '', item.title), el('small', '', byline(item))); row.addEventListener('click', run(() => open(item.id))); rows.append(row);
    }
    body.append(rows);
  }
  async function open(id) {
    const current = state = { ...state, mode: 'read', id };
    const { document } = await api(`/documents/${encodeURIComponent(id)}`);
    if (state !== current) return;
    state.document = document;
    const body = frame(document.title, run(list)), actions = el('div', 'document-actions');
    body.append(el('p', 'fine document-byline', byline(document)));
    if (current.writable) actions.append(button('primary', 'Edit', () => edit(document)));
    actions.append(button('secondary', 'Version history', run(() => history(document))));
    if (isOwner()) actions.append(button('text-button danger', 'Delete', run(async () => {
      if (!window.confirm(t('Delete this document and all of its versions? This cannot be undone.'))) return;
      await api(`/documents/${encodeURIComponent(id)}`, { method: 'DELETE' }); toast(t('Document deleted.')); await list();
    })));
    const content = el('article', 'document-content'); content.dataset.userContent = '';
    if (document.content) content.append(renderDocument(document.content)); else content.append(el('p', 'fine', t('This document is empty.')));
    body.append(actions, content);
  }
  function edit(document) {
    const current = state = { ...state, mode: 'edit', id: document.id, base: document.revision, title: document.title, content: document.content, savedTitle: document.title, savedContent: document.content };
    const leave = () => { if (canLeave()) run(() => document.id ? open(document.id) : list())(); };
    const body = frame(document.id ? document.title : t('New document'), leave), form = el('form', 'document-form');
    const title = el('input'), content = el('textarea'), counter = el('span', 'fine document-counter'), error = el('p', 'error'), latest = el('details', 'document-latest'), save = el('button', 'primary', t('Save'));
    title.maxLength = 120; title.required = true; title.value = document.title; title.setAttribute('aria-label', t('Document title')); title.placeholder = t('Document title');
    content.value = document.content; content.setAttribute('aria-label', t('Document content')); content.placeholder = t('Write the document here. Lines starting with # become headings.');
    error.setAttribute('role', 'alert'); save.type = 'submit'; latest.hidden = true;
    const update = () => { current.title = title.value; current.content = content.value; const size = bytesOf(content.value); counter.textContent = t('{0} / {1} KB', (size / 1024).toFixed(1), maxBytes / 1024); save.disabled = size > maxBytes || !title.value.trim(); counter.classList.toggle('error', size > maxBytes); };
    title.addEventListener('input', update); content.addEventListener('input', update); update();
    form.addEventListener('submit', async event => {
      event.preventDefault(); save.disabled = true; error.textContent = '';
      try {
        const data = { title: title.value.trim(), content: content.value };
        const result = document.id
          ? await api(`/documents/${encodeURIComponent(document.id)}`, { method: 'PUT', data: { ...data, base_revision: current.base } })
          : await api(`/threads/${encodeURIComponent(current.thread)}/documents`, { method: 'POST', data });
        if (state !== current) return;
        toast(t('Document saved.')); await open(result.document.id);
      } catch (failure) {
        if (state !== current) return;
        error.textContent = failure.code === 'document_exists' ? t('A document with this title already exists in this conversation.') : failure.message;
        // Keep the person's text, show what changed meanwhile, and let the next save build on it.
        if (failure.code === 'revision_conflict') try {
          const fresh = (await api(`/documents/${encodeURIComponent(document.id)}`)).document;
          if (state !== current) return;
          current.base = fresh.revision; const text = el('pre', 'document-latest-text', fresh.content); text.dataset.userContent = '';
          latest.replaceChildren(el('summary', '', t('Latest version by {0}', nameOf(fresh.updated_by))), text); latest.hidden = false; latest.open = true;
          error.textContent = t('Someone saved a newer version first. Your text is still here. Add what you need from the latest version below, then save again.');
        } catch { /* The conflict message above still explains what happened. */ }
        update();
      }
    });
    const controls = el('div', 'document-actions'); controls.append(save, button('secondary', 'Cancel', leave), counter);
    form.append(title, content, error, controls, latest); body.append(form); (document.id ? content : title).focus();
  }
  async function history(document) {
    const current = state = { ...state, mode: 'history', id: document.id };
    const { items } = await api(`/documents/${encodeURIComponent(document.id)}/revisions`);
    if (state !== current) return;
    const body = frame(document.title, run(() => open(document.id))), rows = el('div', 'document-list');
    body.append(el('p', 'fine', t('The latest 50 versions are kept.')));
    for (const item of items) {
      const row = el('button', 'document-row'); row.type = 'button'; row.dataset.userContent = '';
      row.append(el('strong', '', item.title), el('small', '', byline(item)));
      row.addEventListener('click', run(() => item.revision === document.revision ? open(document.id) : version(document, item.revision))); rows.append(row);
    }
    body.append(rows);
  }
  async function version(document, number) {
    const current = state = { ...state, mode: 'version' };
    const { revision } = await api(`/documents/${encodeURIComponent(document.id)}/revisions/${number}`);
    if (state !== current) return;
    const body = frame(revision.title, run(() => history(document))), content = el('article', 'document-content'); content.dataset.userContent = '';
    body.append(el('p', 'fine document-byline', byline(revision)));
    if (current.writable) body.append(button('secondary', 'Restore this version', run(async () => {
      await api(`/documents/${encodeURIComponent(document.id)}`, { method: 'PUT', data: { title: revision.title, content: revision.content, base_revision: document.revision } });
      toast(t('Restored as a new version.')); await open(document.id);
    })));
    content.append(renderDocument(revision.content)); body.append(content);
  }
  function stop() { state = null; notice.hidden = true; dialog.replaceChildren(); if (dialog.open) dialog.close(); }
  dialog.addEventListener('cancel', event => { event.preventDefault(); if (canLeave()) stop(); });
  return {
    stop,
    async show(thread, writable) {
      state = { mode: 'list', thread, writable }; frame(t('Shared documents')).append(el('p', 'fine', t('Loading…')));
      if (!dialog.open) dialog.showModal();
      try { await list(); } catch (error) { stop(); toast(error.message); }
    },
    // Follow other members' edits while reading; never touch an open editor.
    async refresh() {
      if (!dialog.open || !state) return;
      if (state.mode === 'list') await list();
      else if (state.mode === 'read' && state.document) {
        const current = state;
        try {
          const { document } = await api(`/documents/${encodeURIComponent(current.id)}`);
          if (state === current && document.revision !== current.document.revision) await open(document.id);
        } catch (error) { if (error.status !== 404) throw error; if (state === current) await list(); }
      }
    }
  };
}
