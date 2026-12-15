// Markdown homework: list documents, upload a .md file, and edit in a
// two-pane view (source on the left, live render on the right). Media files
// are uploaded through /api/homework/media and inserted as markdown refs,
// which the shared renderer turns into <img>/<audio>/<video> elements.
import { api, esc, pageHead, toast } from './ui-core.js';
import { renderMarkdown } from './markdown.js';

const MAX_MD_BYTES = 4 << 20;
let active = null; // { id, name, saveTimer, dirty, saving, token }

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
  if (location.hash.split('?')[0] !== `#/homework/${a.id}`) return;
  const editor = document.getElementById('hw-source');
  const nameInput = document.getElementById('hw-name');
  if (!editor) return;
  a.saving = true;
  const stateEl = document.getElementById('hw-save-state');
  if (stateEl) { stateEl.textContent = '正在保存…'; stateEl.className = 'hw-save saving'; }
  try {
    const name = (nameInput?.value || '').trim() || '未命名作业';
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

async function renderIndex(app) {
  active = null;
  app.innerHTML = `
    ${pageHead('作业', '上传或新建 Markdown 作业，图片 / 音频 / 视频直接拖进正文')}
    <div class="hw-toolbar card">
      <label class="btn btn-primary btn-sm hw-upload-label">
        上传 .md 文件
        <input type="file" id="hw-md-file" accept=".md,.markdown,.txt,text/markdown,text/plain" class="hidden">
      </label>
      <button type="button" class="btn btn-sm" id="hw-new">新建空白作业</button>
      <span class="spacer"></span>
      <span class="hw-hint">编辑时可直接 Ctrl+V 粘贴图片；音频 / 视频用工具栏按钮插入</span>
    </div>
    <section class="card hw-docs" id="hw-docs">
      <div class="hw-docs-head"><h2>我的作业</h2><span>保存在服务器，随时继续编辑</span></div>
      <div class="hw-doc-list">正在读取…</div>
    </section>`;
  await loadList(app);
  app.querySelector('#hw-new').addEventListener('click', async () => {
    try {
      const r = await api('api/homework', { method: 'POST', body: JSON.stringify({ name: '未命名作业', markdown: '' }) });
      location.hash = `#/homework/${r.id}`;
    } catch (err) { toast('新建失败：' + err.message); }
  });
  app.querySelector('#hw-md-file').addEventListener('change', async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_MD_BYTES) { toast('Markdown 文件不能超过 4 MB'); return; }
    try {
      const text = await file.text();
      const name = file.name.replace(/\.(md|markdown|txt)$/i, '') || '未命名作业';
      const r = await api('api/homework', { method: 'POST', body: JSON.stringify({ name, markdown: text }) });
      location.hash = `#/homework/${r.id}`;
    } catch (err) { toast('上传失败：' + err.message); }
  });
}

async function loadList(app) {
  const list = app.querySelector('#hw-docs .hw-doc-list');
  if (!list) return;
  try {
    const d = await api('api/homework/list');
    list.innerHTML = (d.documents || []).length
      ? d.documents.map(doc => `
        <div class="hw-doc-row">
          <a href="#/homework/${doc.id}">${esc(doc.name)}</a>
          <span>${humanSize(doc.size)} · ${when(doc.updated_at)}</span>
          <button type="button" class="btn btn-sm btn-danger" data-hw-delete="${doc.id}"
            aria-label="删除 ${esc(doc.name)}">删除</button>
        </div>`).join('')
      : '<div class="hw-doc-empty">还没有作业。上传 .md 文件或新建一份开始。</div>';
  } catch (err) {
    list.innerHTML = `<div class="hw-doc-empty">读取失败：${esc(err.message)}</div>`;
  }
  list.addEventListener('click', async e => {
    const btn = e.target.closest('[data-hw-delete]');
    if (!btn || !confirm('删除这份作业？此操作不可撤销。')) return;
    try {
      await api(`api/homework/${btn.dataset.hwDelete}`, { method: 'DELETE' });
      toast('已删除');
      await loadList(app);
    } catch (err) { toast('删除失败：' + err.message); }
  });
}

async function renderEditor(app, id) {
  let doc;
  try {
    doc = await api(`api/homework/${id}`);
  } catch (err) {
    app.innerHTML = `${pageHead('作业', '读取失败')}<div class="card empty">${esc(err.message)} · <a href="#/homework">返回列表</a></div>`;
    return;
  }
  active = { id, name: doc.name, saveTimer: 0, dirty: false, saving: false };
  app.innerHTML = `
    ${pageHead('编辑作业', '左侧写 Markdown，右侧实时预览')}
    <div class="hw-editor-bar card">
      <a class="btn btn-sm" href="#/homework">← 作业列表</a>
      <input id="hw-name" class="hw-name-input" value="${esc(doc.name)}" aria-label="作业标题" maxlength="120">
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
    const name = (nameInput.value || '').trim() || '作业';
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
    if (!confirm('删除这份作业？此操作不可撤销。')) return;
    active = null;
    try {
      await api(`api/homework/${id}`, { method: 'DELETE' });
      toast('已删除');
      location.hash = '#/homework';
    } catch (err) { toast('删除失败：' + err.message); location.hash = '#/homework'; }
  });
}

export async function homeworkRoute(app, path) {
  const m = path.match(/^\/homework\/(\d+)$/);
  if (m) {
    await renderEditor(app, m[1]);
    return;
  }
  await renderIndex(app);
}
