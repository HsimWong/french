// 小工具合集：二级导航页 + 各工具入口。新工具只需在 TOOLS 里加一张卡。
import { api, esc, pageHead, toast } from './ui-core.js';
import { flushPDFOverlays, renderPDFLighter } from './pdf-lighter.js';
import { testgenRoute } from './testgen.js';
export { flushPDFOverlays };

const TOOLS = [
  {
    id: 'pdflighter',
    name: 'PDF lighter',
    kicker: 'PDF · 标注',
    desc: '上传 PDF（最大 500 MB），框选高亮、写批注或覆盖文字；批注进入笔记汇总，可下载带标注的 PDF。',
    href: '#/tools/pdflighter',
  },
  {
    id: 'testgen',
    name: 'testgen',
    kicker: '每日 · 练习',
    desc: '每天一套练习题：选择、填空、翻译、写作。上传后在这里作答，客观题自动判分。',
    href: '#/tools/testgen',
  },
];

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

function cardHTML(t) {
  const disabled = !t.href;
  return `<a class="tool-card${disabled ? ' disabled' : ''}" ${disabled ? '' : `href="${t.href}"`}>
    <div class="tool-kicker">${esc(t.kicker)}</div>
    <div class="tool-name">${esc(t.name)}</div>
    <div class="tool-desc">${esc(t.desc)}</div>
    <div class="tool-enter">${disabled ? '建设中' : '打开工具 →'}</div>
  </a>`;
}

async function renderIndex(app) {
  app.innerHTML = `
    ${pageHead('小工具合集', '课程之外的轻量工具，随手打开就能用')}
    <div class="tools-grid">${TOOLS.map(cardHTML).join('')}</div>
    <section class="card tool-docs" id="tool-docs">
      <div class="tool-docs-head"><h2>PDF lighter 最近文档</h2><span>保存在服务器磁盘，单文件最大 500 MB</span></div>
      <div class="tool-doc-list">正在读取…</div>
    </section>`;
  const list = app.querySelector('#tool-docs .tool-doc-list');
  try {
    const d = await api('api/tools/pdf/list');
    list.innerHTML = (d.documents || []).length
      ? d.documents.map(doc => `
        <div class="tool-doc-row">
          <a href="#/tools/pdflighter/${doc.id}">${esc(doc.name)}</a>
          <span>${humanSize(doc.size)} · ${when(doc.created_at)}</span>
          <button type="button" class="btn btn-sm btn-danger" data-tool-pdf-delete="${doc.id}"
            aria-label="删除 ${esc(doc.name)}">删除</button>
        </div>`).join('')
      : '<div class="tool-doc-empty">还没有上传过 PDF。打开 PDF lighter 上传第一份。</div>';
  } catch (err) {
    list.innerHTML = `<div class="tool-doc-empty">读取失败：${esc(err.message)}</div>`;
  }
  list.addEventListener('click', async e => {
    const btn = e.target.closest('[data-tool-pdf-delete]');
    if (!btn || !confirm('删除这份 PDF 及其所有标注？此操作不可撤销。')) return;
    try {
      await api(`api/tools/pdf/${btn.dataset.toolPdfDelete}`, { method: 'DELETE' });
      toast('已删除');
      await renderIndex(app);
    } catch (err) {
      toast('删除失败：' + err.message);
    }
  });
}

export async function toolsRoute(app, path, params) {
  if (path.startsWith('/tools/pdflighter')) {
    await renderPDFLighter(app, path.split('/')[3] || null, params?.get('note'));
    return;
  }
  if (path.startsWith('/tools/testgen')) {
    await testgenRoute(app, path);
    return;
  }
  await flushPDFOverlays(app);
  await renderIndex(app);
}
