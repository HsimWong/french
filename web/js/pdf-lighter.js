// PDF lighter: upload a PDF, drag over a page to highlight, annotate or cover
// text. Notes live in the same note table as book notes, so 笔记汇总 indexes
// them; annotation text is drawn into the downloaded PDF. pdf.js and pdf-lib
// are vendored locally — no CDN at runtime.
import { api, esc, pageHead, toast } from './ui-core.js';

const COLORS = ['#ffe08a', '#a8e6cf', '#ffb3ba', '#b3d4ff'];
const MODES = [
  ['browse', '浏览'],
  ['highlight', '高亮'],
  ['note', '批注'],
  ['cover', '覆盖'],
];

let libPromise = null;
let pdfLibPromise = null;
let state = null;
let scrollFrame = 0;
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

function pdfLib() {
  if (!pdfLibPromise) {
    pdfLibPromise = new Promise((resolve, reject) => {
      if (window.PDFLib) return resolve(window.PDFLib);
      const s = document.createElement('script');
      s.src = new URL('./vendor/pdf-lib/pdf-lib.min.js', import.meta.url).href;
      s.onload = () => window.PDFLib ? resolve(window.PDFLib) : reject(new Error('pdf-lib 加载失败'));
      s.onerror = () => reject(new Error('pdf-lib 加载失败'));
      document.head.appendChild(s);
    });
  }
  return pdfLibPromise;
}

function uid() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function tint(hex) {
  return /^#[0-9a-fA-F]{6}$/.test(hex || '') ? `${hex}38` : '#ffe08a38';
}

// Cover text sits directly on the page, so use a darker shade of the chosen
// colour — the palette itself is pale and would be unreadable as font colour.
function coverInk(hex) {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex || '')) return '#111111';
  const n = parseInt(hex.slice(1), 16);
  const part = shift => Math.round(((n >> shift) & 255) * 0.55).toString(16).padStart(2, '0');
  return `#${part(16)}${part(8)}${part(0)}`;
}

function clampFont(v) {
  return Math.round(Math.max(0.5, Math.min(2.6, Number(v) || 1)) * 100) / 100;
}

function fontOf(o) {
  return clampFont(o?.fs ?? 1);
}

// The toolbar font size applies to the focused cover box or the selected note;
// with neither, it sets the default for new annotations.
function activeFontOverlay(s) {
  if (!s) return null;
  if (s.activeCover) {
    const cover = s.overlays.find(x => x.id === s.activeCover && x.type === 'cover');
    if (cover) return cover;
  }
  if (s.selectedNote) return s.overlays.find(x => x.id === s.selectedNote) || null;
  return null;
}

function currentFont(s) {
  const o = activeFontOverlay(s);
  return o ? fontOf(o) : clampFont(s?.font ?? 1);
}

function updateFontLabel(app) {
  const label = app.querySelector('#pdf-font');
  if (!label || !state) return;
  const o = activeFontOverlay(state);
  label.textContent = `${Math.round(fontOf(o || { fs: state.font }) * 100)}%`;
}

function applyNoteFont(input, o) {
  const px = (12 * fontOf(o)).toFixed(1);
  input.style.fontSize = `${px}px`;
  const item = input.closest('.pdf-note-item');
  const preview = item?.querySelector('.pdf-note-preview');
  if (preview) preview.style.fontSize = `${px}px`;
}

function changeFont(app, delta) {
  const s = state;
  if (!s) return;
  const o = activeFontOverlay(s);
  if (o) {
    o.fs = clampFont((Number(o.fs) || 1) + delta);
    paintMarks(app);
    if (o.type === 'note') {
      const input = app.querySelector(`[data-pdf-note-text="${o.id}"]`);
      if (input) {
        applyNoteFont(input, o);
        input.style.height = 'auto';
        input.style.height = `${Math.max(60, input.scrollHeight + 2)}px`;
      }
    }
    scheduleSave(app);
  } else {
    s.font = clampFont((Number(s.font) || 1) + delta);
  }
  updateFontLabel(app);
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
  const fontPct = Math.round(currentFont(s) * 100);
  return `<div class="pdf-toolbar">
    <a class="btn btn-sm" href="#/tools">← 小工具</a>
    <span class="pdf-doc-name">${esc(s.doc.name)} <span class="pdf-doc-size">${humanSize(s.doc.size)}</span></span>
    <span class="spacer"></span>
    <span class="pdf-tool-label">工具</span>${modes}
    <span class="pdf-tool-label">颜色</span>${colors}
    <span class="pdf-tool-label">字号</span>
    <button type="button" class="btn btn-sm" data-pdf-action="font-small" aria-label="缩小字号">A−</button>
    <span class="pdf-font" id="pdf-font">${fontPct}%</span>
    <button type="button" class="btn btn-sm" data-pdf-action="font-big" aria-label="放大字号">A＋</button>
    <button type="button" class="btn btn-sm" data-pdf-action="zoom-out" aria-label="缩小">−</button>
    <span class="pdf-zoom" id="pdf-zoom">${Math.round(s.scale * 100)}%</span>
    <button type="button" class="btn btn-sm" data-pdf-action="zoom-in" aria-label="放大">＋</button>
    <button type="button" class="btn btn-sm" data-pdf-action="download">下载标注版</button>
    <span class="pdf-save-state" id="pdf-save-state">已保存</span>
    <button type="button" class="btn btn-sm" data-pdf-action="change">更换 PDF</button>
  </div>`;
}

function uploadHTML(list) {
  return `<section class="card pdf-upload" id="pdf-drop">
    <div class="pdf-upload-icon">PDF</div>
    <div><strong>选择或拖入一个 PDF</strong><div class="pdf-upload-hint">保存在服务器磁盘（TOOL_PDF_DIR），单个最大 500 MB；也可以直接把 PDF 放进该目录，刷新后会出现在列表里。</div></div>
    <button type="button" class="btn btn-primary" data-pdf-action="choose">选择文件</button>
  </section>
  ${list.length ? `<div class="section-label">最近文档</div>
    <div class="pdf-recent">${list.map(d => `<a class="pdf-recent-item" href="#/tools/pdflighter/${d.id}">
      <span class="pdf-recent-name">${esc(d.name)}</span>
      <span class="pdf-recent-meta">${humanSize(d.size)} · ${when(d.created_at)}</span>
    </a>`).join('')}</div>` : ''}`;
}

function notesPanelHTML(s) {
  // Show every annotation overlay, even if its note row has not been created
  // yet — the panel must always be the place where annotations are written.
  const notes = (s.overlays || []).filter(o => o.type === 'note');
  return `<aside class="pdf-notes-panel">
    <div class="pdf-notes-head">批注 <span>${notes.length}</span></div>
    <div id="pdf-notes-list">${notes.length ? notes.map((o, i) => `
      <div class="pdf-note-item" data-note-overlay="${esc(o.id)}" data-page="${o.page}">
        <div class="pdf-note-meta"><span class="pdf-note-no">${i + 1}</span> 第 ${o.page} 页
          <span class="pdf-note-actions">
            <button type="button" class="btn btn-sm" data-pdf-note-jump="${esc(o.id)}">定位</button>
            <button type="button" class="btn btn-sm btn-danger" data-pdf-note-del="${esc(o.id)}">删除</button>
          </span>
        </div>
        <div class="pdf-note-preview" style="font-size:${(12 * fontOf(o)).toFixed(1)}px">${esc((o.text || '').replace(/\s+/g, ' ').trim()) || '（空批注）'}</div>
        <textarea rows="3" data-pdf-note-text="${esc(o.id)}" style="font-size:${(12 * fontOf(o)).toFixed(1)}px" placeholder="写点笔记…">${esc(o.text || '')}</textarea>
      </div>`).join('') : '<div class="pdf-note-empty">用“批注”工具框选区域，页面上会高亮该区域并标号，文字在这里编辑，并进入笔记汇总。</div>'}</div>
  </aside>`;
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

async function createNoteRecord(o) {
  const r = await api('api/notes', {
    method: 'POST',
    body: JSON.stringify({
      pdf_id: Number(state.doc.id), pdf_page: o.page, pdf_overlay_id: o.id,
      quote: `PDF 第 ${o.page} 页`, text: o.text || '',
    }),
  });
  return r.id;
}

async function saveNoteText(overlayID, text) {
  const o = state.overlays.find(x => x.id === overlayID);
  if (!o) return;
  o.text = text;
  if (!o.note_id) {
    // The first edit can happen before indexing finished; create the note row
    // now so 笔记汇总 picks it up.
    try {
      o.note_id = await createNoteRecord(o);
      state.notes.push({ id: o.note_id, text, pdf_overlay_id: o.id, pdf_page: o.page });
    } catch (err) {
      toast('笔记索引失败：' + err.message);
      return;
    }
  } else {
    const n = state.notes.find(x => x.id === o.note_id);
    if (n) n.text = text;
    try {
      await api(`api/notes/${o.note_id}`, { method: 'PUT', body: JSON.stringify({ text }) });
    } catch (err) {
      toast('笔记保存失败：' + err.message);
    }
  }
}

function noteTimers() {
  return state.noteSaveTimers || (state.noteSaveTimers = new Map());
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
    // Stream through the server's Range support instead of downloading the
    // whole file: a 60 MB PDF must not be buffered in memory before page 1 can
    // appear. pdf.js fetches only the byte ranges for pages it renders.
    s.pdf = await lib.getDocument({ url: s.doc.url, rangeChunkSize: 65536 }).promise;
    const [saved, noteData] = await Promise.all([
      api(`api/tools/pdf/${s.doc.id}/overlays`),
      api(`api/notes?pdf_id=${s.doc.id}`),
    ]);
    s.overlays = Array.isArray(saved.overlays) ? saved.overlays : [];
    s.notes = Array.isArray(noteData.notes) ? noteData.notes : [];
    const byOverlay = new Map(s.notes.map(n => [n.pdf_overlay_id, n]));
    for (const o of s.overlays) {
      const n = o.type === 'note' ? byOverlay.get(o.id) : null;
      if (n) { o.note_id = n.id; o.text = n.text; }
    }
    // Older note overlays had no note row: migrate them once into 笔记汇总.
    for (const o of s.overlays.filter(x => x.type === 'note' && !x.note_id)) {
      try {
        o.note_id = await createNoteRecord(o);
        s.notes.push({ id: o.note_id, text: o.text, pdf_overlay_id: o.id, pdf_page: o.page });
      } catch (_) { /* leave the marker visible even if indexing failed */ }
    }
    // Decide where to open before building shells: buildPages scrolls there
    // before attaching the observer, so only the target page is rendered
    // instead of page 1 followed by a jump.
    let startPage = 0, startY = 0;
    const pos = readSavedPosition(s.doc.id);
    if (s.focusNote) {
      const o = s.overlays.find(x => x.id === s.focusNote);
      if (o) { startPage = o.page; s.selectedNote = o.id; }
    } else if (pos.page > 0) {
      startPage = pos.page;
    } else {
      startY = pos.y;
    }
    setStatus('');
    await buildPages(app, startPage, startY);
    renderNotesPanel(app);
    if (s.focusNote) {
      const o = s.overlays.find(x => x.id === s.focusNote);
      if (o) { focusOverlay(app, o); s.focusNote = null; }
    }
  } catch (err) {
    setStatus('加载失败：' + err.message, 'bad');
  }
}

function renderNotesPanel(app) {
  if (!state?.pdf) return;
  const old = app.querySelector('.pdf-notes-panel');
  if (!old) return;
  const wrap = document.createElement('div');
  wrap.innerHTML = notesPanelHTML(state);
  old.replaceWith(wrap.firstElementChild);
  syncNotesToVisiblePage(app);
  updateFontLabel(app);
}

function markHTML(o, pageWidth, noteIndex) {
  const id = esc(o.id);
  const pos = `left:${(o.x * 100).toFixed(3)}%;top:${(o.y * 100).toFixed(3)}%;`;
  const size = `width:${(o.w * 100).toFixed(3)}%;height:${(o.h * 100).toFixed(3)}%;`;
  const tools = `<span class="pdf-mark-tools">
    <button type="button" data-mark-edit="${id}" title="编辑">✎</button>
    <button type="button" data-mark-del="${id}" title="删除">×</button></span>`;
  const font = Math.max(9, Math.min(60, Math.round(pageWidth * 0.018 * fontOf(o))));
  if (o.type === 'highlight') {
    return `<div class="pdf-mark pdf-highlight" data-mark="${id}"
      style="${pos}${size}background:${tint(o.color)}">${tools}</div>`;
  }
  if (o.type === 'cover') {
    // Keep the controls out of the editable text box: a small bar sits above
    // the region, the box itself only holds the replacement text.
    const bar = `<span class="pdf-cover-bar">
      <span class="pdf-cover-drag" data-cover-drag="${id}" title="按住拖动可移动覆盖框">✥</span>
      <button type="button" data-mark-edit="${id}" title="编辑覆盖文字">编辑</button>
      <button type="button" data-mark-del="${id}" title="取消覆盖">取消</button></span>`;
    return `<div class="pdf-mark pdf-cover-wrap" data-mark="${id}" style="${pos}${size}">
      ${bar}<div class="pdf-cover" style="font-size:${font}px;color:${coverInk(o.color)}"><span class="pdf-cover-text" contenteditable="true" spellcheck="false"
      data-cover-text="${id}" title="直接修改文字，Enter 换行">${esc(o.text || '')}</span></div></div>`;
  }
  // A note is a highlighted region with a number badge; the text itself is
  // edited in the right-side panel, not pasted onto the page.
  return `<div class="pdf-mark pdf-note-region" data-mark="${id}"
    style="${pos}${size}background:${tint(o.color)};border-color:${o.color}">
    <button type="button" class="pdf-note-badge" data-pdf-note-focus="${id}" title="跳到批注">${noteIndex}</button>${tools}</div>`;
}

function syncActiveMark(app) {
  if (!state) return;
  const id = state.selectedNote || state.expandedNote || null;
  app.querySelectorAll('.pdf-mark.pdf-note-region').forEach(el => {
    el.classList.toggle('is-active', el.dataset.mark === id);
  });
}

function paintMarks(app) {
  if (!state?.pdf) return;
  const noteOrder = new Map(state.overlays.filter(o => o.type === 'note').map((o, i) => [o.id, i + 1]));
  app.querySelectorAll('.pdf-page').forEach(el => {
    const page = Number(el.dataset.page);
    const surface = el.querySelector('.pdf-surface');
    const box = el.querySelector('.pdf-marks');
    if (!box || !surface) return;
    box.innerHTML = state.overlays.filter(o => o.page === page)
      .map(o => markHTML(o, surface.clientWidth || 720, noteOrder.get(o.id) || 1)).join('');
  });
  syncActiveMark(app);
}

async function renderPage(app, el, num) {
  const s = state;
  const prev = s.pageTasks?.get(num) || Promise.resolve();
  const task = prev.catch(() => {}).then(async () => {
    if (state !== s || !s.pdf) return;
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
  });
  if (!s.pageTasks) s.pageTasks = new Map();
  s.pageTasks.set(num, task);
  return task;
}

// Keep every page shell at its final size from the start. Without an explicit
// width an unrendered canvas defaults to 300px, so page N shifts when it is
// rendered and a page-based restore lands in the wrong place.
function syncSurfaceWidths(app, s) {
  const width = Math.round((s.baseWidth || 595) * s.scale);
  app.querySelectorAll('.pdf-surface').forEach(el => { el.style.width = width + 'px'; });
}

async function buildPages(app, startPage = 0, startY = 0) {
  const s = state;
  const host = app.querySelector('#pdf-pages');
  if (!host || !s?.pdf) return;
  s.observer?.disconnect();
  host.innerHTML = '';
  // All pages of one PDF share the same viewport ratio; reserve it up front
  // so the shell heights are final before anything is rendered.
  let baseWidth = 595, ratio = '595 / 842';
  try {
    const vp = (await s.pdf.getPage(1)).getViewport({ scale: 1 });
    baseWidth = vp.width;
    ratio = `${vp.width} / ${vp.height}`;
  } catch (_) { /* keep the A4 fallback */ }
  s.baseWidth = baseWidth;
  const surfaceStyle = `aspect-ratio:${ratio};width:${Math.round(baseWidth * s.scale)}px`;
  for (let i = 1; i <= s.pdf.numPages; i++) {
    const el = document.createElement('div');
    el.className = 'pdf-page';
    el.dataset.page = String(i);
    el.innerHTML = `<div class="pdf-page-head">第 ${i} / ${s.pdf.numPages} 页</div>
      <div class="pdf-surface" style="${surfaceStyle}"><canvas></canvas><div class="pdf-overlay"></div><div class="pdf-marks"></div></div>`;
    host.appendChild(el);
    bindSurface(app, el, i);
  }
  paintMarks(app);
  // Jump to the remembered spot while the shells still have only their
  // reserved size — before the observer can render page 1. Only pages within
  // the observer's margin around this position will ever be fetched/drawn.
  if (startPage > 0) {
    const target = host.querySelector(`.pdf-page[data-page="${startPage}"]`);
    if (target) window.scrollTo(0, Math.max(0, window.scrollY + target.getBoundingClientRect().top - 8));
  } else if (startY > 0) {
    window.scrollTo(0, startY);
  }
  s.observer = new IntersectionObserver(entries => {
    entries.forEach(en => {
      if (!en.isIntersecting) return;
      s.observer.unobserve(en.target);
      renderPage(app, en.target, Number(en.target.dataset.page)).catch(err => toast('页面渲染失败：' + err.message));
    });
  }, { rootMargin: '500px' });
  host.querySelectorAll('.pdf-page').forEach(el => s.observer.observe(el));
  requestAnimationFrame(() => updateHScroll(app));
}

function focusOverlay(app, o) {
  if (!o) return;
  const el = [...app.querySelectorAll('.pdf-page')].find(x => Number(x.dataset.page) === o.page);
  if (!el) return;
  // Scroll to the marked region itself when it is painted, otherwise to the
  // page. This restores the exact spot the reader was annotating.
  const mark = [...el.querySelectorAll('[data-mark]')].find(x => x.dataset.mark === o.id);
  if (mark) {
    const r = mark.getBoundingClientRect();
    const target = window.scrollY + r.top - window.innerHeight * 0.35;
    window.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
    mark.classList.remove('pdf-flash');
    void mark.offsetWidth;
    mark.classList.add('pdf-flash');
    setTimeout(() => mark.classList.remove('pdf-flash'), 1400);
  } else {
    el.scrollIntoView({ block: 'center' });
  }
}

// Scroll only the notes panel (not the whole window) so a panel-driven jump
// never moves the PDF page out from under the reader.
// Keep the box's midline on the screen midline. The last notes can't reach
// the midline by scrolling alone, so grow the panel's bottom padding just
// enough to let this one scroll up to the centre.
function centerNoteInPanel(panel, item) {
  if (!panel || !item) return;
  panel.style.paddingBottom = '';
  const ir = item.getBoundingClientRect();
  const want = panel.scrollTop + (ir.top + ir.height / 2) - window.innerHeight / 2;
  const max = panel.scrollHeight - panel.clientHeight;
  if (want > max) panel.style.paddingBottom = `${8 + Math.ceil(want - max)}px`;
  panel.scrollTop = Math.max(0, want);
}

function focusNoteInPanel(app, overlayID) {
  const input = app.querySelector(`[data-pdf-note-text="${overlayID}"]`);
  if (!input) return;
  input.focus({ preventScroll: true });
  centerNoteInPanel(app.querySelector('.pdf-notes-panel'), input.closest('.pdf-note-item'));
}

// As the reader scrolls the PDF, keep the right-side notes in step with the
// page currently under the reading line.
function visiblePage(app, line) {
  const pages = [...app.querySelectorAll('.pdf-page')];
  if (!pages.length) return 0;
  // A page straddling the reading line wins.
  for (const el of pages) {
    const r = el.getBoundingClientRect();
    if (r.top <= line && r.bottom > line) return Number(el.dataset.page);
  }
  // Between two pages (the gap): take the one whose lower edge is closest
  // above the line, i.e. the page the reader just finished.
  let best = 0, bestTop = -Infinity;
  for (const el of pages) {
    const r = el.getBoundingClientRect();
    if (r.top <= line && r.top > bestTop) { bestTop = r.top; best = Number(el.dataset.page); }
  }
  return best || Number(pages[0].dataset.page);
}

function selectNote(app, overlayID, focusPanel = false) {
  if (!state) return;
  if (!overlayID) state.activeCover = null;
  state.selectedNote = overlayID || null;
  syncNotesToVisiblePage(app);
  updateFontLabel(app);
  if (focusPanel && overlayID) focusNoteInPanel(app, overlayID);
}

function syncNotesToVisiblePage(app) {
  if (!state?.pdf) return;
  const panel = app.querySelector('.pdf-notes-panel');
  if (!panel) return;
  const active = document.activeElement;
  const typing = active && panel.contains(active) && active.tagName === 'TEXTAREA';
  const items = [...panel.querySelectorAll('.pdf-note-item')];
  if (!items.length) return;

  let expandedID = null;
  let selected = null;
  if (state.selectedNote) {
    selected = items.find(el => el.dataset.noteOverlay === state.selectedNote) || null;
    if (selected) {
      expandedID = state.selectedNote;
    } else {
      state.selectedNote = null;
    }
  }
  if (!selected) {
    // No pinned selection: expand only the annotation whose on-page marker
    // sits closest to the viewport's vertical centre line.
    const mid = window.innerHeight / 2;
    let bestDist = Infinity;
    for (const el of app.querySelectorAll('.pdf-mark[data-mark]')) {
      const o = state.overlays.find(x => x.id === el.dataset.mark);
      if (o?.type !== 'note') continue;
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight) continue;
      const dist = Math.abs((r.top + r.bottom) / 2 - mid);
      if (dist < bestDist) { bestDist = dist; expandedID = el.dataset.mark; }
    }
  }

  const prevExpanded = state.expandedNote;
  state.expandedNote = expandedID;
  syncActiveMark(app);
  items.forEach(el => {
    const isExpanded = el.dataset.noteOverlay === expandedID;
    el.classList.toggle('expanded', isExpanded);
    el.classList.toggle('active', isExpanded);
  });
  if (expandedID) {
    const area = items.find(el => el.dataset.noteOverlay === expandedID)?.querySelector('textarea');
    if (area) {
      area.style.height = 'auto';
      area.style.height = `${Math.max(60, area.scrollHeight + 2)}px`;
    }
  }
  if (expandedID && expandedID !== prevExpanded && !typing) {
    const item = items.find(el => el.dataset.noteOverlay === expandedID);
    if (item) centerNoteInPanel(panel, item);
  }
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
  overlay.addEventListener('pointerup', async e => {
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
      color: s.color, text: '', note_id: 0, fs: Number(s.font) || 1,
    };
    s.overlays.push(o);
    paintMarks(app);
    if (s.mode === 'cover') {
      // Drop straight into editing the replacement text, no extra click.
      s.activeCover = o.id;
      updateFontLabel(app);
      const input = app.querySelector(`[data-cover-text="${o.id}"]`);
      if (input) input.focus();
    }
    if (s.mode === 'note') {
      // Pin the freshly created note so it stays expanded while the user
      // writes it, and show the right-side annotation area immediately.
      s.activeCover = null;
      s.selectedNote = o.id;
      s.annotationMadeAt = Date.now();
      renderNotesPanel(app);
      updateFontLabel(app);
      focusNoteInPanel(app, o.id);
      try {
        o.note_id = await createNoteRecord(o);
        s.notes.push({ id: o.note_id, text: o.text, pdf_overlay_id: o.id, pdf_page: o.page });
      } catch (err) { toast('笔记索引失败：' + err.message); }
    }
    scheduleSave(app);
  });
  overlay.addEventListener('pointercancel', () => {
    start = null;
    preview?.remove();
    preview = null;
  });
}

// The page list is as tall as the whole PDF, so its own horizontal scrollbar
// sits at the very bottom of the document — unreachable when zoomed past the
// pane width. Mirror scrollLeft on a slider fixed to the viewport bottom.
function updateHScroll(app) {
  const pages = app.querySelector('#pdf-pages');
  const bar = app.querySelector('#pdf-hscroll');
  const range = bar?.querySelector('input');
  if (!pages || !bar || !range) return;
  const max = Math.max(0, pages.scrollWidth - pages.clientWidth);
  bar.classList.toggle('on', max > 1);
  if (max <= 1) return;
  const r = pages.getBoundingClientRect();
  const left = Math.max(8, r.left);
  bar.style.left = `${left}px`;
  bar.style.width = `${Math.max(120, Math.min(r.width, window.innerWidth - left - 8))}px`;
  range.max = String(max);
  range.value = String(Math.min(max, Math.round(pages.scrollLeft)));
}

function bindHScroll(app) {
  const pages = app.querySelector('#pdf-pages');
  const range = app.querySelector('#pdf-hscroll input');
  if (!pages || !range) return;
  pages.addEventListener('scroll', () => updateHScroll(app), { passive: true });
  range.addEventListener('input', () => { pages.scrollLeft = Number(range.value); });
}

function scrollKey(docId) { return `pdflighter:scroll:${docId}`; }
function pageKey(docId) { return `pdflighter:page:${docId}`; }

function saveScroll(app) {
  if (!state?.doc?.id) return;
  try { localStorage.setItem(scrollKey(state.doc.id), String(Math.round(window.scrollY))); } catch (_) { /* storage disabled */ }
  // The page number is the robust anchor: a pixel offset drifts when the
  // window size or zoom changes between visits.
  const page = app && visiblePage(app, 64 + window.innerHeight * 0.22);
  if (page) {
    try { localStorage.setItem(pageKey(state.doc.id), String(page)); } catch (_) { /* storage disabled */ }
  }
}

function readSavedPosition(docId) {
  let y = 0, page = 0;
  try { y = Number(localStorage.getItem(scrollKey(docId)) || 0) || 0; } catch (_) { /* ignore */ }
  try { page = Number(localStorage.getItem(pageKey(docId)) || 0) || 0; } catch (_) { /* ignore */ }
  return { y, page };
}

function bindApp(app) {
  if (boundApps.has(app)) return;
  boundApps.add(app);
  window.addEventListener('scroll', () => {
    if (!state?.pdf || !app.querySelector('.pdf-notes-panel')) return;
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      saveScroll(app);
      syncNotesToVisiblePage(app);
    });
  }, { passive: true });
  app.addEventListener('focusin', e => {
    const s = state;
    if (!s) return;
    const cover = e.target.closest('[data-cover-text]');
    if (!cover) return;
    s.activeCover = cover.dataset.coverText;
    if (s.selectedNote) {
      s.selectedNote = null;
      syncNotesToVisiblePage(app);
    }
    updateFontLabel(app);
  });
  window.addEventListener('resize', () => updateHScroll(app), { passive: true });
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && state?.selectedNote) {
      selectNote(app, null);
    }
  });
  let coverDrag = null;
  app.addEventListener('pointerdown', e => {
    const handle = e.target.closest('[data-cover-drag]');
    if (!handle || e.button !== 0) return;
    const o = state?.overlays.find(x => x.id === handle.dataset.coverDrag);
    const mark = handle.closest('.pdf-mark');
    const surface = mark?.closest('.pdf-page')?.querySelector('.pdf-surface');
    if (!o || !mark || !surface) return;
    e.preventDefault();
    e.stopPropagation();
    coverDrag = { handle, o, mark, sx: e.clientX, sy: e.clientY, ox: o.x, oy: o.y, sr: surface.getBoundingClientRect(), moved: false };
    mark.classList.add('dragging');
    handle.setPointerCapture(e.pointerId);
  });
  app.addEventListener('pointermove', e => {
    const d = coverDrag;
    if (!d) return;
    d.o.x = Math.max(0, Math.min(1 - d.o.w, d.ox + (e.clientX - d.sx) / d.sr.width));
    d.o.y = Math.max(0, Math.min(1 - d.o.h, d.oy + (e.clientY - d.sy) / d.sr.height));
    d.mark.style.left = `${(d.o.x * 100).toFixed(3)}%`;
    d.mark.style.top = `${(d.o.y * 100).toFixed(3)}%`;
    d.moved = true;
  });
  const endCoverDrag = () => {
    const d = coverDrag;
    if (!d) return;
    coverDrag = null;
    d.mark.classList.remove('dragging');
    if (d.moved) scheduleSave(app);
  };
  app.addEventListener('pointerup', endCoverDrag);
  app.addEventListener('pointercancel', endCoverDrag);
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
    const jump = e.target.closest('[data-pdf-note-jump]');
    if (jump) {
      const o = s.overlays.find(x => x.id === jump.dataset.pdfNoteJump);
      if (o) { selectNote(app, o.id); focusOverlay(app, o); }
      return;
    }
    // Clicking the number badge on the page scrolls to its note in the panel.
    const badge = e.target.closest('[data-pdf-note-focus]');
    if (badge) {
      selectNote(app, badge.dataset.pdfNoteFocus, true);
      return;
    }
    const noteDel = e.target.closest('[data-pdf-note-del]');
    if (noteDel) {
      const oid = noteDel.dataset.pdfNoteDel;
      const o = s.overlays.find(x => x.id === oid);
      if (o?.note_id) {
        try { await api(`api/notes/${o.note_id}`, { method: 'DELETE' }); } catch (err) { toast('删除笔记失败：' + err.message); }
        s.notes = s.notes.filter(x => x.id !== o.note_id);
      }
      s.overlays = s.overlays.filter(x => x.id !== oid);
      paintMarks(app);
      renderNotesPanel(app);
      scheduleSave(app);
      return;
    }
    const noteItem = e.target.closest('.pdf-note-item');
    if (noteItem) {
      selectNote(app, noteItem.dataset.noteOverlay, true);
      return;
    }
    const del = e.target.closest('[data-mark-del]');
    if (del) {
      const o = s.overlays.find(x => x.id === del.dataset.markDel);
      if (o?.note_id) {
        try { await api(`api/notes/${o.note_id}`, { method: 'DELETE' }); } catch (_) { /* marker still goes */ }
        s.notes = s.notes.filter(x => x.id !== o.note_id);
      }
      s.overlays = s.overlays.filter(x => x.id !== del.dataset.markDel);
      paintMarks(app);
      renderNotesPanel(app);
      scheduleSave(app);
      return;
    }
    const edit = e.target.closest('[data-mark-edit]');
    if (edit) {
      const o = s.overlays.find(x => x.id === edit.dataset.markEdit);
      const input = o?.type === 'cover'
        ? app.querySelector(`[data-cover-text="${o.id}"]`)
        : null;
      if (input) { input.focus(); input.scrollIntoView({ block: 'nearest' }); return; }
      if (o?.type === 'note') { selectNote(app, o.id, true); return; }
      if (!o) return;
      const text = prompt('修改内容：', o.text || '');
      if (text === null) return;
      o.text = text.trim();
      paintMarks(app);
      scheduleSave(app);
      return;
    }
    const action = e.target.closest('[data-pdf-action]')?.dataset.pdfAction;
    if (action === 'font-small' || action === 'font-big') {
      changeFont(app, action === 'font-big' ? 0.1 : -0.1);
      return;
    }
    if (action === 'zoom-in' || action === 'zoom-out') {
      await changeZoom(app, action === 'zoom-in' ? 0.15 : -0.15);
      return;
    }
    if (action === 'download') {
      await downloadAnnotated(app);
      return;
    }
    if (action === 'choose' || action === 'change') {
      app.querySelector('#pdf-file')?.click();
      return;
    }
    // Clicking a note region on the page selects it (pins it expanded in the
    // right panel). Clicking blank page space releases the selection.
    const noteMark = e.target.closest('.pdf-mark.pdf-note-region');
    if (noteMark) {
      selectNote(app, noteMark.dataset.mark, true);
      return;
    }
    if ((s.selectedNote || s.activeCover) && e.target.closest('.pdf-overlay')
        && Date.now() - (s.annotationMadeAt || 0) > 300) {
      selectNote(app, null);
    }
  });
  app.addEventListener('input', e => {
    const s = state;
    if (!s) return;
    const cover = e.target.closest('[data-cover-text]');
    if (cover) {
      const o = s.overlays.find(x => x.id === cover.dataset.coverText);
      if (o) { o.text = cover.innerText.slice(0, 4000); scheduleSave(app); }
      return;
    }
    const note = e.target.closest('[data-pdf-note-text]');
    if (note) {
      s.lastNoteInputAt = Date.now();
      const oid = note.dataset.pdfNoteText;
      const text = note.value.slice(0, 4000);
      const o = s.overlays.find(x => x.id === oid);
      if (o) o.text = text;
      const preview = note.closest('.pdf-note-item')?.querySelector('.pdf-note-preview');
      if (preview) preview.textContent = text.replace(/\s+/g, ' ').trim() || '（空批注）';
      note.style.height = 'auto';
      note.style.height = `${Math.max(60, note.scrollHeight + 2)}px`;
      const timers = noteTimers();
      clearTimeout(timers.get(oid));
      timers.set(oid, setTimeout(() => saveNoteText(oid, text), 600));
    }
  });
}

async function changeZoom(app, delta) {
  const s = state;
  if (!s?.pdf) return;
  const host = app.querySelector('#pdf-pages');
  // Anchor to the page at the reading line so zoom keeps the same spot in the
  // same page. host.getBoundingClientRect().top was used directly before, but
  // it turns negative once the document is scrolled; every page then passed
  // the skip test, page 1 became the anchor, and scrollY never moved while
  // page heights changed — leaving the reader on a different page.
  const top = Math.max(
    0,
    (host?.getBoundingClientRect().top || 0) + 4,
    app.querySelector('.topbar')?.getBoundingClientRect().bottom || 0,
    app.querySelector('.pdf-toolbar')?.getBoundingClientRect().bottom || 0,
  );
  let anchor = null;
  for (const el of app.querySelectorAll('.pdf-page')) {
    const r = el.getBoundingClientRect();
    if (r.bottom <= top) continue;
    anchor = { num: Number(el.dataset.page), ratio: Math.max(0, Math.min(1, (top - r.top) / Math.max(1, r.height))) };
    break;
  }
  const next = Math.max(0.7, Math.min(2.2, Math.round((s.scale + delta) * 100) / 100));
  if (next === s.scale) return;
  s.scale = next;
  const label = app.querySelector('#pdf-zoom');
  if (label) label.textContent = `${Math.round(s.scale * 100)}%`;
  // Resize every shell, not just rendered ones, so unrendered pages keep the
  // right height and the observer/scroll maths stay consistent after zooming.
  syncSurfaceWidths(app, s);
  const tasks = [];
  for (const el of app.querySelectorAll('.pdf-page.rendered')) {
    tasks.push(renderPage(app, el, Number(el.dataset.page)));
  }
  await Promise.allSettled(tasks);
  if (anchor) {
    const el = [...app.querySelectorAll('.pdf-page')].find(x => Number(x.dataset.page) === anchor.num);
    if (el) {
      const r = el.getBoundingClientRect();
      window.scrollBy(0, r.top + r.height * anchor.ratio - top);
    }
  }
  paintMarks(app);
  requestAnimationFrame(() => updateHScroll(app));
}

function wrapText(ctx, text, maxWidth) {
  const lines = [];
  let line = '';
  for (const ch of (text || '')) {
    if (ch === '\n') { lines.push(line); line = ''; continue; }
    if (ctx.measureText(line + ch).width > maxWidth && line) { lines.push(line); line = ch; }
    else line += ch;
  }
  if (line) lines.push(line);
  return lines;
}

async function downloadAnnotated(app) {
  const s = state;
  if (!s?.pdf) return;
  const status = app.querySelector('#pdf-status');
  const say = (t, kind = '') => { if (status) { status.textContent = t; status.className = 'pdf-status ' + kind; } };
  try {
    say('正在生成带标注的 PDF…');
    await saveOverlays(app);
    const [PDFLib, res] = await Promise.all([pdfLib(), fetch(s.doc.url)]);
    const pdfBytes = await res.arrayBuffer();
    const src = await PDFLib.PDFDocument.load(pdfBytes);
    const out = await PDFLib.PDFDocument.create();
    const scale = 1.6;
    const lib = await pdfjs();
    const raw = await fetch(s.doc.url).then(r => r.arrayBuffer());
    const renderDoc = await lib.getDocument({ data: new Uint8Array(raw) }).promise;
    const notePages = s.overlays.filter(o => o.type === 'note');
    const noteNumbers = new Map(notePages.map((o, i) => [o.id, i + 1]));
    for (let num = 1; num <= src.getPageCount(); num++) {
      say(`正在生成第 ${num} / ${src.getPageCount()} 页…`);
      const page = await renderDoc.getPage(num);
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      const ctx = canvas.getContext('2d');
      ctx.scale(1, 1);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const o of s.overlays.filter(x => x.page === num)) {
        const x = o.x * vp.width, y = o.y * vp.height;
        const w = o.w * vp.width, h = o.h * vp.height;
        if (o.type === 'highlight') {
          ctx.save();
          ctx.globalAlpha = 0.38;
          ctx.fillStyle = /^#[0-9a-fA-F]{6}$/.test(o.color) ? o.color : '#ffe08a';
          ctx.fillRect(x, y, w, h);
          ctx.restore();
        } else if (o.type === 'cover') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(x, y, w, h);
          ctx.strokeStyle = '#888888';
          ctx.lineWidth = 1;
          ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
          ctx.fillStyle = coverInk(o.color);
          const fontSize = Math.max(8, Math.min(60, Math.round(vp.width * 0.018 * fontOf(o))));
          ctx.font = `${fontSize}px sans-serif`;
          ctx.textBaseline = 'middle';
          const lines = wrapText(ctx, o.text || '', Math.max(1, w - 6));
          const lineHeight = fontSize * 1.25;
          lines.forEach((line, i) => ctx.fillText(line, x + 3, y + h / 2 + (i - (lines.length - 1) / 2) * lineHeight));
        } else if (o.type === 'note') {
          ctx.save();
          ctx.globalAlpha = 0.34;
          ctx.fillStyle = /^#[0-9a-fA-F]{6}$/.test(o.color) ? o.color : '#ffe08a';
          ctx.fillRect(x, y, w, h);
          ctx.restore();
          ctx.strokeStyle = '#b26a08';
          ctx.lineWidth = 1;
          ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
          const no = String(noteNumbers.get(o.id) || 1);
          ctx.fillStyle = '#b26a08';
          ctx.beginPath();
          ctx.arc(x + 1, Math.max(9, y), 9, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#fff';
          ctx.font = 'bold 11px sans-serif';
          ctx.textBaseline = 'middle';
          ctx.fillText(no, x - 2, Math.max(9, y) + 1);
        }
      }
      const png = canvas.toDataURL('image/png').split(',')[1];
      const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
      const img = await out.embedPng(bytes);
      const p = out.addPage([src.getPage(num).getWidth(), src.getPage(num).getHeight()]);
      p.drawImage(img, { x: 0, y: 0, width: p.getWidth(), height: p.getHeight() });
    }
    // Notes that were edited in 笔记汇总 are already synced into overlays by
    // the backend, so the marks above carry the latest text.
    if (notePages.length) {
      const c = document.createElement('canvas');
      c.width = 1200; c.height = 1697;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.fillStyle = '#111111'; ctx.font = 'bold 34px sans-serif';
      ctx.fillText('PDF 批注', 70, 90);
      ctx.font = '20px sans-serif';
      notePages.forEach((o, i) => {
        const y = 150 + i * 90;
        if (y > c.height - 90) return;
        ctx.fillStyle = '#b26a08';
        ctx.fillText(`#${i + 1}`, 70, y);
        ctx.fillStyle = '#666666';
        ctx.fillText(`第 ${o.page} 页`, 130, y);
        ctx.fillStyle = '#111111';
        ctx.fillText(String(o.text || '').slice(0, 90), 240, y);
      });
      const png = c.toDataURL('image/png').split(',')[1];
      const bytes = Uint8Array.from(atob(png), c2 => c2.charCodeAt(0));
      const img = await out.embedPng(bytes);
      const p = out.addPage([595, 842]);
      p.drawImage(img, { x: 0, y: 0, width: 595, height: 842 });
    }
    const blob = new Blob([await out.save()], { type: 'application/pdf' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (s.doc.name || 'document').replace(/\.pdf$/i, '') + '-标注.pdf';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    say('');
    toast('带标注的 PDF 已下载');
  } catch (err) {
    say('导出失败：' + err.message, 'bad');
    toast('导出失败：' + err.message);
  }
}

export async function flushPDFOverlays(app) {
  if (state?.doc && state.dirty) await saveOverlays(app);
  saveScroll(app);
}

export async function renderPDFLighter(app, docId, focusNote = null) {
  const same = state && String(state.docId || '') === String(docId || '');
  if (!same) {
    try { if (state?.doc && state.dirty) await saveOverlays(app); } catch (_) { /* ignore */ }
    state = {
      docId: docId || null, doc: null, pdf: null, overlays: [], notes: [],
      mode: 'browse', color: COLORS[0], scale: 1.25, observer: null,
      pageTasks: new Map(), noteSaveTimers: new Map(), focusNote,
      selectedNote: null, expandedNote: null, font: 1, activeCover: null,
      dirty: false, saveTimer: 0,
    };
  } else if (focusNote) {
    state.focusNote = focusNote;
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
    <div class="pdf-workspace"><div id="pdf-pages" class="pdf-pages"></div>${notesPanelHTML(state)}</div>
    <div class="pdf-hscroll" id="pdf-hscroll"><input type="range" min="0" max="0" value="0" step="1" aria-label="横向滚动画布"></div>`;
  bindUpload(app);
  bindHScroll(app);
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
