// Markdown homework: list documents, upload a .md file, and edit in a
// two-pane view (source on the left, live render on the right). Media files
// are uploaded through /api/homework/media and inserted as markdown refs,
// which the shared renderer turns into <img>/<audio>/<video> elements.
import { api, esc, pageHead, toast } from './ui-core.js';
import { renderMarkdown } from './markdown.js';

const MAX_MD_BYTES = 4 << 20;
// 作业 and 课文笔记 share every route and editor; only base path, label and
// the stored `kind` differ. Keeping them in one table avoids duplicate code.
const CONF = {
  homework: { base: '/homework', title: '作业', newLabel: '作业', blank: '未命名作业' },
  lesson: { base: '/lesson-notes', title: '课文笔记', newLabel: '笔记', blank: '未命名笔记' },
};
let active = null; // { id, kind, name, saveTimer, dirty, saving }

function humanSize(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}

// Save pending edits before leaving the route (the shell calls this on every
// navigation away from /homework). Returns a promise so the hash can settle.
export async function flushHomeworkDoc() {
  const a = active;
  if (!a || !a.dirty) return;
  clearTimeout(a.saveTimer);
  await save(a, true);
}

async function save(a, force = false) {
  if (!a || a.saving || (!a.dirty && !force)) return;
  const editor = document.getElementById('hw-source');
  const nameInput = document.getElementById('hw-name');
  if (!editor) return;
  a.saving = true;
  const stateEl = document.getElementById('hw-save-state');
  if (stateEl) { stateEl.textContent = '正在保存…'; stateEl.className = 'hw-save saving'; }
  try {
    const name = (nameInput?.value || '').trim() || (CONF[a.kind] || CONF.homework).blank;
    await api(`api/homework/${a.id}`, {
      method: 'PUT',
      body: JSON.stringify({ name, markdown: editor.value }),
    });
    a.name = name;
    a.dirty = false;
    if (stateEl) { stateEl.textContent = `已保存 ${when(new Date().toISOString())}`; stateEl.className = 'hw-save ok'; }
  } catch (err) {
    if (stateEl) { stateEl.textContent = '保存失败：' + err.message; stateEl.className = 'hw-save bad'; }
  } finally {
    a.saving = false;
  }
}

async function renderIndex(app, kind) {
  const cfg = CONF[kind] || CONF.homework;
  active = null;
  app.innerHTML = `
    ${pageHead(cfg.title, `上传或新建 Markdown ${cfg.title}，图片 / 音频 / 视频直接拖进正文`)}
    <div class="hw-toolbar card">
      <label class="btn btn-primary btn-sm hw-upload-label">
        上传 .md 文件
        <input type="file" id="hw-md-file" accept=".md,.markdown,.txt,text/markdown,text/plain" class="hidden">
      </label>
      <button type="button" class="btn btn-sm" id="hw-new">新建空白${cfg.newLabel}</button>
      <span class="spacer"></span>
      <span class="hw-hint">编辑时可直接 Ctrl+V 粘贴图片；音频 / 视频用工具栏按钮插入</span>
    </div>
    <section class="card hw-docs" id="hw-docs">
      <div class="hw-docs-head"><h2>我的${cfg.title}</h2><span>保存在服务器，随时继续编辑</span></div>
      <div class="hw-doc-list">正在读取…</div>
    </section>`;
  await loadList(app, kind);
  app.querySelector('#hw-new').addEventListener('click', async () => {
    try {
      const r = await api('api/homework', { method: 'POST', body: JSON.stringify({ name: cfg.blank, markdown: '', kind }) });
      location.hash = `#${cfg.base}/${r.id}/edit`;
    } catch (err) { toast('新建失败：' + err.message); }
  });
  app.querySelector('#hw-md-file').addEventListener('change', async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_MD_BYTES) { toast('Markdown 文件不能超过 4 MB'); return; }
    try {
      const text = await file.text();
      const name = file.name.replace(/\.(md|markdown|txt)$/i, '') || cfg.blank;
      const r = await api('api/homework', { method: 'POST', body: JSON.stringify({ name, markdown: text, kind }) });
      location.hash = `#${cfg.base}/${r.id}/edit`;
    } catch (err) { toast('上传失败：' + err.message); }
  });
}

async function loadList(app, kind) {
  const cfg = CONF[kind] || CONF.homework;
  const list = app.querySelector('#hw-docs .hw-doc-list');
  if (!list) return;
  try {
    const d = await api(`api/homework/list?kind=${kind}`);
    list.innerHTML = (d.documents || []).length
      ? d.documents.map(doc => `
        <div class="hw-doc-row">
          <a href="#${cfg.base}/${doc.id}">${esc(doc.name)}</a>
          <span>${humanSize(doc.size)} · ${when(doc.updated_at)}</span>
          <button type="button" class="btn btn-sm btn-danger" data-hw-delete="${doc.id}"
            aria-label="删除 ${esc(doc.name)}">删除</button>
        </div>`).join('')
      : `<div class="hw-doc-empty">还没有${cfg.title}。上传 .md 文件或新建一份开始。</div>`;
  } catch (err) {
    list.innerHTML = `<div class="hw-doc-empty">读取失败：${esc(err.message)}</div>`;
  }
  list.addEventListener('click', async e => {
    const btn = e.target.closest('[data-hw-delete]');
    if (!btn || !confirm(`删除这份${cfg.title}？此操作不可撤销。`)) return;
    try {
      await api(`api/homework/${btn.dataset.hwDelete}`, { method: 'DELETE' });
      toast('已删除');
      await loadList(app, kind);
    } catch (err) { toast('删除失败：' + err.message); }
  });
}

async function renderView(app, id, kind) {
  const cfg = CONF[kind] || CONF.homework;
  active = null;
  let doc;
  try {
    doc = await api(`api/homework/${id}`);
  } catch (err) {
    app.innerHTML = `${pageHead(cfg.title, '读取失败')}<div class="card empty">${esc(err.message)} · <a href="#${cfg.base}">返回列表</a></div>`;
    return;
  }
  app.innerHTML = `
    ${pageHead(doc.name, cfg.title)}
    <div class="hw-editor-bar card">
      <a class="btn btn-sm" href="#${cfg.base}">← ${cfg.title}列表</a>
      <span class="spacer"></span>
      <a class="btn btn-primary btn-sm" href="#${cfg.base}/${id}/edit">编辑</a>
    </div>
    <article class="card hw-preview hw-view md-body" id="hw-view"></article>`;
  app.querySelector('#hw-view').innerHTML = renderMarkdown(doc.markdown) || '<span class="sum-placeholder">还没有内容，点击「编辑」开始写…</span>';
}

async function renderEditor(app, id, kind) {
  const cfg = CONF[kind] || CONF.homework;
  let doc;
  try {
    doc = await api(`api/homework/${id}`);
  } catch (err) {
    app.innerHTML = `${pageHead(cfg.title, '读取失败')}<div class="card empty">${esc(err.message)} · <a href="#${cfg.base}">返回列表</a></div>`;
    return;
  }
  active = { id, kind, name: doc.name, saveTimer: 0, dirty: false, saving: false };
  app.innerHTML = `
    ${pageHead('编辑' + cfg.title, '左侧写 Markdown，右侧实时预览')}
    <div class="hw-editor-bar card">
      <a class="btn btn-sm" href="#${cfg.base}">← ${cfg.title}列表</a>
      <input id="hw-name" class="hw-name-input" value="${esc(doc.name)}" aria-label="${cfg.title}标题" maxlength="120">
      <span class="spacer"></span>
      <span class="hw-save" id="hw-save-state"></span>
      <label class="btn btn-sm hw-media-label">＋ 图片
        <input type="file" data-hw-media="image" accept="image/jpeg,image/png,image/gif,image/webp" class="hidden"></label>
      <label class="btn btn-sm hw-media-label">＋ 音频
        <input type="file" data-hw-media="audio" accept="audio/*,.mp3,.m4a,.ogg,.wav" class="hidden"></label>
      <label class="btn btn-sm hw-media-label">＋ 视频
        <input type="file" data-hw-media="video" accept="video/mp4,video/webm" class="hidden"></label>
      <button type="button" class="btn btn-sm" id="hw-download" title="下载 .md 源文件">下载 .md</button>
      <button type="button" class="btn btn-sm btn-danger" id="hw-delete">删除</button>
    </div>
    <div class="hw-grid">
      <div class="hw-pane">
        <div class="hw-pane-label">Markdown 源码</div>
        <textarea id="hw-source" class="hw-source" spellcheck="false"
          placeholder="# 标题&#10;&#10;正文… 可直接 Ctrl+V 粘贴图片，或用工具栏插入图片 / 音频 / 视频">${esc(doc.markdown)}</textarea>
      </div>
      <div class="hw-pane">
        <div class="hw-pane-label">实时预览</div>
        <div id="hw-preview" class="hw-preview md-body"></div>
      </div>
    </div>`;

  const source = app.querySelector('#hw-source');
  const preview = app.querySelector('#hw-preview');
  const nameInput = app.querySelector('#hw-name');
  const draw = () => { preview.innerHTML = renderMarkdown(source.value) || '<span class="sum-placeholder">预览为空，左侧开始写…</span>'; };
  draw();

  const markDirty = () => {
    const a = active;
    if (!a) return;
    a.dirty = true;
    const st = document.getElementById('hw-save-state');
    if (st) { st.textContent = '有未保存的修改…'; st.className = 'hw-save pending'; }
    clearTimeout(a.saveTimer);
    a.saveTimer = setTimeout(() => save(a), 900);
  };
  source.addEventListener('input', () => { draw(); markDirty(); });
  nameInput.addEventListener('input', markDirty);
  window.addEventListener('beforeunload', () => { if (active?.dirty) { flushHomeworkDoc(); } });

  // Shared by the toolbar buttons and Ctrl+V paste. The backend sniffs the
  // bytes, so a pasted image (usually "image.png" with no real filename) is
  // still recognised correctly.
  async function uploadMedia(file, expectedKind) {
    if (!file) return;
    const form = new FormData();
    form.append('file', file, file.name || 'pasted.png');
    try {
      toast('正在上传…');
      const r = await api('api/homework/media', { method: 'POST', body: form });
      if (expectedKind && r.kind !== expectedKind) toast(`已按文件内容识别为${r.kind === 'image' ? '图片' : r.kind === 'audio' ? '音频' : '视频'}`);
      const start = source.selectionStart ?? source.value.length;
      const end = source.selectionEnd ?? start;
      const snippet = r.markdown;
      source.value = source.value.slice(0, start) + snippet + source.value.slice(end);
      source.setSelectionRange(start + snippet.length, start + snippet.length);
      source.focus();
      draw();
      markDirty();
    } catch (err) { toast('上传失败：' + err.message); }
  }

  app.querySelectorAll('[data-hw-media]').forEach(input => {
    input.addEventListener('change', async e => {
      const file = e.target.files?.[0];
      const kind = input.dataset.hwMedia;
      e.target.value = '';
      await uploadMedia(file, kind);
    });
  });

  // Paste an image straight from the clipboard; plain-text paste keeps the
  // browser default so normal editing is unaffected.
  source.addEventListener('paste', e => {
    const items = e.clipboardData?.items;
    if (!items) return;
    let file = null;
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        file = item.getAsFile();
        break;
      }
    }
    if (!file) return;
    e.preventDefault();
    uploadMedia(file, 'image');
  });

  app.querySelector('#hw-download').addEventListener('click', () => {
    const name = (nameInput.value || '').trim() || cfg.title;
    const blob = new Blob([source.value], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name.replace(/[\\/:*?"<>|]/g, '_') + '.md';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  app.querySelector('#hw-delete').addEventListener('click', async () => {
    if (!confirm(`删除这份${cfg.title}？此操作不可撤销。`)) return;
    active = null;
    try {
      await api(`api/homework/${id}`, { method: 'DELETE' });
      toast('已删除');
      location.hash = `#${cfg.base}`;
    } catch (err) { toast('删除失败：' + err.message); location.hash = `#${cfg.base}`; }
  });
}

// Both /homework and /lesson-notes land here; the path prefix selects which
// collection to show, everything else (editor, media, autosave) is shared.
export async function homeworkRoute(app, path) {
  const kind = path.startsWith('/lesson-notes') ? 'lesson' : 'homework';
  const m = path.match(/^\/(homework|lesson-notes)\/(\d+)(\/edit)?$/);
  if (m) {
    if (m[3]) await renderEditor(app, m[2], kind);
    else await renderView(app, m[2], kind);
    return;
  }
  await renderIndex(app, kind);
}
