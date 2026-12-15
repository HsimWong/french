// PDF lighter: upload a PDF, drag over a page to highlight, annotate or cover
// text. Overlays are stored as normalised coordinates so they survive zoom and
// window resizes. pdf.js is vendored locally, no CDN at runtime.
import { api, esc, pageHead, toast } from './ui-core.js';

const COLORS = ['#ffe08a', '#a8e6cf', '#ffb3ba', '#b3d4ff'];
const MODES = [
  ['browse', '浏览'],
  ['highlight', '高亮'],
  ['note', '批注'],
  ['cover', '覆盖'],
];

let libPromise = null;
let state = null;
const boundApps = new WeakSet();

function pdfjs() {
  if (!libPromise) {
    libPromise = import(new URL('./vendor/pdfjs/pdf.min.mjs', import.meta.url).href).then(lib => {
      lib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
      return lib;
    });
  }
  return libPromise;
}

function uid() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function tint(hex) {
  return /^#[0-9a-fA-F]{6}$/.test(hex || '') ? `${hex}70` : '#ffe08a70';
}

function humanSize(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function when(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false });
}

function toolbarHTML(s) {
  if (!s.doc) return '';
  const modes = MODES.map(([id, label]) => `<button type="button" class="btn btn-sm${s.mode === id ? ' on' : ''}"
    data-pdf-mode="${id}">${label}</button>`).join('');
  const colors = COLORS.map(c => `<button type="button" class="pdf-color${s.color === c ? ' on' : ''}"
    style="background:${c}" data-pdf-color="${c}" aria-label="颜色 ${c}"></button>`).join('');
  return `<div class="pdf-toolbar">
    <a class="btn btn-sm" href="#/tools">← 小工具</a>
    <span class="pdf-doc-name">${esc(s.doc.name)} <span class="pdf-doc-size">${humanSize(s.doc.size)}</span></span>
    <span class="spacer"></span>
    <span class="pdf-tool-label">工具</span>${modes}
    <span class="pdf-tool-label">颜色</span>${colors}
    <button type="button" class="btn btn-sm" data-pdf-action="zoom-out" aria-label="缩小">−</button>
    <span class="pdf-zoom" id="pdf-zoom">${Math.round(s.scale * 100)}%</span>
    <button type="button" class="btn btn-sm" data-pdf-action="zoom-in" aria-label="放大">＋</button>
    <span class="pdf-save-state" id="pdf-save-state">已保存</span>
    <button type="button" class="btn btn-sm" data-pdf-action="change">更换 PDF</button>
  </div>`;
}

function uploadHTML(list) {
  return `<section class="card pdf-upload" id="pdf-drop">
    <div class="pdf-upload-icon">PDF</div>
    <div><strong>选择或拖入一个 PDF</strong><div class="pdf-upload-hint">保存在本站数据库中，最大 25 MB；高亮、批注和覆盖文字会自动保存。</div></div>
    <button type="button" class="btn btn-primary" data-pdf-action="choose">选择文件</button>
  </section>
  ${list.length ? `<div class="section-label">最近文档</div>
    <div class="pdf-recent">${list.map(d => `<a class="pdf-recent-item" href="#/tools/pdflighter/${d.id}">
      <span class="pdf-recent-name">${esc(d.name)}</span>
      <span class="pdf-recent-meta">${humanSize(d.size)} · ${when(d.created_at)}</span>
    </a>`).join('')}</div>` : ''}`;
}

function setSaveState(app, text, kind = '') {
  const el = app.querySelector('#pdf-save-state');
  if (!el) return;
  el.textContent = text;
  el.className = 'pdf-save-state ' + kind;
}

function scheduleSave(app) {
  if (!state?.doc) return;
  state.dirty = true;
  setSaveState(app, '未保存…', 'dirty');
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => saveOverlays(app), 700);
}

async function saveOverlays(app) {
  if (!state?.doc || !state.dirty) return;
  clearTimeout(state.saveTimer);
  try {
    await api(`api/tools/pdf/${state.doc.id}/overlays`, {
      method: 'PUT', body: JSON.stringify({ overlays: state.overlays }),
    });
    state.dirty = false;
    setSaveState(app, '已保存', 'ok');
  } catch (err) {
    setSaveState(app, '保存失败', 'bad');
    toast('标注保存失败：' + err.message);
  }
}

async function upload(app, file) {
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
    toast('请选择 PDF 文件');
    return;
  }
  setSaveState(app, '上传中…');
  const fd = new FormData();
  fd.append('file', file);
  try {
    const res = await fetch('api/tools/pdf', { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    toast('PDF 已上传');
    location.hash = `#/tools/pdflighter/${data.id}`;
  } catch (err) {
    setSaveState(app, '上传失败', 'bad');
    toast('上传失败：' + err.message);
  }
}

async function loadDocument(app) {
  const s = state;
  const setStatus = (text, kind = '') => {
    const el = app.querySelector('#pdf-status');
    if (el) { el.textContent = text; el.className = 'pdf-status ' + kind; }
  };
  try {
    setStatus('正在加载 PDF 引擎…');
    const lib = await pdfjs();
    setStatus('正在读取 PDF…');
    const res = await fetch(s.doc.url);
    if (!res.ok) throw new Error('PDF 读取失败');
    const buf = await res.arrayBuffer();
    s.pdf = await lib.getDocument({ data: new Uint8Array(buf) }).promise;
    const saved = await api(`api/tools/pdf/${s.doc.id}/overlays`);
    s.overlays = Array.isArray(saved.overlays) ? saved.overlays : [];
    setStatus('');
    buildPages(app);
  } catch (err) {
    setStatus('加载失败：' + err.message, 'bad');
  }
}

function markHTML(o, pageWidth) {
  const id = esc(o.id);
  const pos = `left:${(o.x * 100).toFixed(3)}%;top:${(o.y * 100).toFixed(3)}%;`;
  const size = `width:${(o.w * 100).toFixed(3)}%;height:${(o.h * 100).toFixed(3)}%;`;
  const tools = `<span class="pdf-mark-tools">
    <button type="button" data-mark-edit="${id}" title="编辑">✎</button>
    <button type="button" data-mark-del="${id}" title="删除">×</button></span>`;
  const font = Math.max(11, Math.min(24, Math.round(pageWidth * 0.018)));
  if (o.type === 'highlight') {
    return `<div class="pdf-mark pdf-highlight" data-mark="${id}"
      style="${pos}${size}background:${tint(o.color)}">${tools}</div>`;
  }
  if (o.type === 'cover') {
    return `<div class="pdf-mark pdf-cover" data-mark="${id}"
      style="${pos}${size}font-size:${font}px">${esc(o.text || '')}${tools}</div>`;
  }
  return `<div class="pdf-mark pdf-note" data-mark="${id}"
    style="${pos}max-width:${Math.max(180, Math.round(pageWidth * 0.3))}px;font-size:${Math.max(11, font - 1)}px;border-color:${o.color}">
    <span class="pdf-note-text">${esc(o.text || '')}</span>${tools}</div>`;
}

function paintMarks(app) {
  if (!state?.pdf) return;
  app.querySelectorAll('.pdf-page').forEach(el => {
    const page = Number(el.dataset.page);
    const surface = el.querySelector('.pdf-surface');
    const box = el.querySelector('.pdf-marks');
    if (!box || !surface) return;
    box.innerHTML = state.overlays.filter(o => o.page === page)
      .map(o => markHTML(o, surface.clientWidth || 720)).join('');
  });
}

async function renderPage(app, el, num) {
  const s = state;
  const page = await s.pdf.getPage(num);
  const base = page.getViewport({ scale: 1 });
  const surface = el.querySelector('.pdf-surface');
  surface.style.aspectRatio = `${base.width} / ${base.height}`;
  const viewport = page.getViewport({ scale: s.scale });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = el.querySelector('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
  canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
  canvas.style.width = `${viewport.width}px`;
  canvas.style.height = `${viewport.height}px`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  await page.render({ canvasContext: ctx, viewport }).promise;
  el.classList.add('rendered');
  paintMarks(app);
}

function buildPages(app) {
  const s = state;
  const host = app.querySelector('#pdf-pages');
  if (!host || !s?.pdf) return;
  s.observer?.disconnect();
  host.innerHTML = '';
  s.observer = new IntersectionObserver(entries => {
    entries.forEach(en => {
      if (!en.isIntersecting) return;
      s.observer.unobserve(en.target);
      renderPage(app, en.target, Number(en.target.dataset.page)).catch(err => toast('页面渲染失败：' + err.message));
    });
  }, { rootMargin: '500px' });
  for (let i = 1; i <= s.pdf.numPages; i++) {
    const el = document.createElement('div');
    el.className = 'pdf-page';
    el.dataset.page = String(i);
    el.innerHTML = `<div class="pdf-page-head">第 ${i} / ${s.pdf.numPages} 页</div>
      <div class="pdf-surface"><canvas></canvas><div class="pdf-overlay"></div><div class="pdf-marks"></div></div>`;
    host.appendChild(el);
    bindSurface(app, el, i);
    s.observer.observe(el);
  }
  paintMarks(app);
}

function bindSurface(app, el, pageNo) {
  const overlay = el.querySelector('.pdf-overlay');
  let start = null;
  let preview = null;

  const point = e => {
    const r = overlay.getBoundingClientRect();
    return { x: Math.max(0, Math.min(r.width, e.clientX - r.left)), y: Math.max(0, Math.min(r.height, e.clientY - r.top)), w: r.width, h: r.height };
  };
  const box = (a, b) => ({
    x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y),
  });

  overlay.addEventListener('pointerdown', e => {
    const s = state;
    if (!s || s.mode === 'browse' || e.button !== 0) return;
    e.preventDefault();
    overlay.setPointerCapture(e.pointerId);
    start = point(e);
    preview = document.createElement('div');
    preview.className = `pdf-preview preview-${s.mode}`;
    overlay.appendChild(preview);
    const r = box(start, start);
    preview.style.left = `${r.x}px`; preview.style.top = `${r.y}px`;
    preview.style.width = `${r.w}px`; preview.style.height = `${r.h}px`;
  });
  overlay.addEventListener('pointermove', e => {
    if (!start || !preview) return;
    const r = box(start, point(e));
    preview.style.left = `${r.x}px`; preview.style.top = `${r.y}px`;
    preview.style.width = `${r.w}px`; preview.style.height = `${r.h}px`;
  });
  overlay.addEventListener('pointerup', e => {
    if (!start || !preview) return;
    const s = state;
    const base = box(start, point(e));
    start = null;
    preview.remove();
    preview = null;
    if (base.w < 3 && base.h < 3 && s.mode === 'highlight') return;
    const r = overlay.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const o = {
      id: uid(), page: pageNo, type: s.mode,
      x: Math.min(0.995, base.x / r.width), y: Math.min(0.995, base.y / r.height),
      w: Math.min(1 - base.x / r.width, Math.max(0.012, base.w / r.width)),
      h: Math.min(1 - base.y / r.height, Math.max(0.012, base.h / r.height)),
      color: s.color, text: '',
    };
    if (s.mode === 'note') {
      const text = prompt('批注内容：');
      if (!text) return;
      o.text = text.trim();
      o.w = 0; o.h = 0;
    } else if (s.mode === 'cover') {
      const text = prompt('覆盖文字（留空则仅遮盖原字符）：');
      if (text === null) return;
      o.text = text.trim();
      o.color = '#ffffff';
    }
    s.overlays.push(o);
    paintMarks(app);
    scheduleSave(app);
  });
  overlay.addEventListener('pointercancel', () => {
    start = null;
    preview?.remove();
    preview = null;
  });
}

function bindApp(app) {
  if (boundApps.has(app)) return;
  boundApps.add(app);
  app.addEventListener('click', async e => {
    const s = state;
    if (!s) return;
    const mode = e.target.closest('[data-pdf-mode]');
    if (mode) {
      s.mode = mode.dataset.pdfMode;
      app.querySelectorAll('[data-pdf-mode]').forEach(b => b.classList.toggle('on', b === mode));
      return;
    }
    const color = e.target.closest('[data-pdf-color]');
    if (color) {
      s.color = color.dataset.pdfColor;
      app.querySelectorAll('[data-pdf-color]').forEach(b => b.classList.toggle('on', b === color));
      return;
    }
    const del = e.target.closest('[data-mark-del]');
    if (del) {
      s.overlays = s.overlays.filter(o => o.id !== del.dataset.markDel);
      paintMarks(app);
      scheduleSave(app);
      return;
    }
    const edit = e.target.closest('[data-mark-edit]');
    if (edit) {
      const o = s.overlays.find(x => x.id === edit.dataset.markEdit);
      if (!o) return;
      const text = prompt('修改内容：', o.text || '');
      if (text === null) return;
      o.text = text.trim();
      paintMarks(app);
      scheduleSave(app);
      return;
    }
    const action = e.target.closest('[data-pdf-action]')?.dataset.pdfAction;
    if (action === 'zoom-in' || action === 'zoom-out') {
      s.scale = Math.max(0.7, Math.min(2.2, Math.round((s.scale + (action === 'zoom-in' ? 0.15 : -0.15)) * 100) / 100));
      const label = app.querySelector('#pdf-zoom');
      if (label) label.textContent = `${Math.round(s.scale * 100)}%`;
      if (s.pdf) buildPages(app);
      return;
    }
    if (action === 'choose' || action === 'change') {
      app.querySelector('#pdf-file')?.click();
    }
  });
}

export async function flushPDFOverlays(app) {
  if (state?.doc && state.dirty) await saveOverlays(app);
}

export async function renderPDFLighter(app, docId) {
  const same = state && String(state.docId || '') === String(docId || '');
  if (!same) {
    try { if (state?.doc && state.dirty) await saveOverlays(app); } catch (_) { /* ignore */ }
    state = {
      docId: docId || null, doc: null, pdf: null, overlays: [],
      mode: 'browse', color: COLORS[0], scale: 1.25, observer: null,
      dirty: false, saveTimer: 0,
    };
  }
  bindApp(app);

  if (!state.docId) {
    app.innerHTML = `${pageHead('PDF lighter', '上传 PDF，在页面上高亮、批注、覆盖字符')}
      <input type="file" id="pdf-file" accept="application/pdf,.pdf" class="hidden">
      <div id="pdf-status" class="pdf-status"></div>
      ${uploadHTML((await api('api/tools/pdf/list')).documents || [])}`;
    bindUpload(app);
    return;
  }

  if (!state.doc) {
    try {
      const d = await api('api/tools/pdf/list');
      state.doc = (d.documents || []).find(x => String(x.id) === String(state.docId)) || {
        id: Number(state.docId), name: `文档 ${state.docId}`, size: 0,
        url: `api/tools/pdf/${state.docId}`,
      };
    } catch (_) {
      state.doc = { id: Number(state.docId), name: `文档 ${state.docId}`, size: 0, url: `api/tools/pdf/${state.docId}` };
    }
  }

  app.innerHTML = `${pageHead('PDF lighter', '框选文字即可高亮；批注与覆盖会自动保存')}
    <input type="file" id="pdf-file" accept="application/pdf,.pdf" class="hidden">
    ${toolbarHTML(state)}
    <div id="pdf-status" class="pdf-status"></div>
    <div id="pdf-pages" class="pdf-pages"></div>`;
  bindUpload(app);
  await loadDocument(app);
}

function bindUpload(app) {
  const input = app.querySelector('#pdf-file');
  if (input) input.addEventListener('change', e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    upload(app, file);
  });
  const drop = app.querySelector('#pdf-drop');
  if (drop) {
    drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('drag-over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('drag-over'));
    drop.addEventListener('drop', e => {
      e.preventDefault();
      drop.classList.remove('drag-over');
      upload(app, e.dataTransfer?.files?.[0]);
    });
  }
}
