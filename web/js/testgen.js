// Daily test sets: list by date, answer the four question types in the
// browser and grade locally. Answers are never sent back to the server.
import { api, esc, pageHead, toast } from './ui-core.js';

const TYPE_LABEL = { choice: '选择题', fill: '填空题', translate: '翻译', writing: '写作' };

function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? esc(iso) : d.toLocaleString('zh-CN', { hour12: false });
}

function normalise(s) {
  return String(s || '').trim().replace(/\s+/g, ' ').toLowerCase()
    .replace(/[.。!?！？]+$/, '');
}

async function renderIndex(app) {
  app.innerHTML = `
    ${pageHead('testgen · 每日练习', '每天一套：选择、填空、翻译、写作')}
    <section class="card tg-docs" id="tg-docs">
      <div class="tool-docs-head"><h2>已发布的练习</h2><span>由每日任务上传，按日期归档</span></div>
      <div class="tg-doc-list">正在读取…</div>
    </section>`;
  await loadList(app);
}

async function loadList(app) {
  const list = app.querySelector('#tg-docs .tg-doc-list');
  if (!list) return;
  try {
    const d = await api('api/tools/testgen/list');
    list.innerHTML = (d.sets || []).length
      ? d.sets.map(s => `
        <div class="tg-doc-row">
          <a href="#/tools/testgen/${s.date}"><b>${esc(s.date)}</b> ${esc(s.title)}</a>
          <span>${s.count} 题</span>
          <button type="button" class="btn btn-sm btn-danger" data-tg-delete="${esc(s.date)}"
            aria-label="删除 ${esc(s.date)} 的练习">删除</button>
        </div>`).join('')
      : '<div class="tg-doc-empty">还没有发布练习。每日任务上传后会出现在这里。</div>';
  } catch (err) {
    list.innerHTML = `<div class="tg-doc-empty">读取失败：${esc(err.message)}</div>`;
  }
  list.addEventListener('click', async e => {
    const btn = e.target.closest('[data-tg-delete]');
    if (!btn || !confirm(`删除 ${btn.dataset.tgDelete} 的练习？此操作不可撤销。`)) return;
    try {
      await api(`api/tools/testgen/${btn.dataset.tgDelete}`, { method: 'DELETE' });
      toast('已删除');
      await loadList(app);
    } catch (err) { toast('删除失败：' + err.message); }
  });
}

function questionHTML(q, i) {
  const head = `<div class="tg-q-head"><span class="tg-q-no">${i + 1}</span>
    <span class="tg-q-type">${TYPE_LABEL[q.type] || q.type}</span></div>
    <div class="tg-q-prompt">${esc(q.prompt)}</div>`;
  let body = '';
  if (q.type === 'choice') {
    body = `<div class="tg-options">${(q.options || []).map((o, k) => `
      <label class="tg-option"><input type="radio" name="tg-q-${i}" value="${k}"> ${esc(o)}</label>`).join('')}</div>`;
  } else if (q.type === 'writing') {
    body = `<textarea class="tg-writing" data-tg-answer="${i}" rows="6" placeholder="在这里写作…"></textarea>`;
  } else {
    body = `<input class="tg-input" data-tg-answer="${i}" type="text"
      placeholder="${q.type === 'translate' ? '输入译文…' : '输入答案…'}">`;
  }
  return `<section class="card tg-q" data-tg-q="${i}" data-tg-type="${esc(q.type)}">${head}${body}
    <div class="tg-q-result" data-tg-result="${i}"></div></section>`;
}

async function renderSet(app, date) {
  let doc;
  try {
    doc = await api(`api/tools/testgen/${encodeURIComponent(date)}?with_keys=1`);
  } catch (err) {
    app.innerHTML = `${pageHead('testgen', '读取失败')}<div class="card empty">${esc(err.message)} · <a href="#/tools/testgen">返回列表</a></div>`;
    return;
  }
  app.innerHTML = `
    ${pageHead(doc.title, `${doc.date} · ${(doc.questions || []).length} 题`)}
    <div class="tg-editor-bar card">
      <a class="btn btn-sm" href="#/tools/testgen">← 练习列表</a>
      <span class="spacer"></span>
      <button type="button" class="btn btn-sm" id="tg-reset">重新作答</button>
      <button type="button" class="btn btn-primary btn-sm" id="tg-submit">提交并判分</button>
    </div>
    <div id="tg-score" class="tg-score"></div>
    ${(doc.questions || []).map(questionHTML).join('')}`;
  app.querySelector('#tg-reset').addEventListener('click', () => {
    app.querySelectorAll('input,textarea').forEach(el => {
      if (el.type === 'radio') el.checked = false;
      else el.value = '';
      el.classList.remove('tg-wrong', 'tg-right');
    });
    app.querySelectorAll('.tg-q-result').forEach(el => { el.innerHTML = ''; });
    app.querySelector('#tg-score').textContent = '';
  });
  app.querySelector('#tg-submit').addEventListener('click', () => {
    let right = 0, graded = 0, wrong = 0;
    (doc.questions || []).forEach((q, i) => {
      const card = app.querySelector(`[data-tg-q="${i}"]`);
      const result = card.querySelector(`[data-tg-result="${i}"]`);
      let given = '';
      if (q.type === 'choice') {
        const picked = card.querySelector(`input[name="tg-q-${i}"]:checked`);
        given = picked ? (q.options[Number(picked.value)] || '') : '';
      } else {
        given = card.querySelector(`[data-tg-answer="${i}"]`).value;
      }
      if (q.type === 'writing') {
        result.innerHTML = `<div class="tg-ok">已提交，请对照参考答案自评</div>
          <div class="tg-answer">参考答案：${esc(q.answer || '（未提供）')}</div>
          ${q.hint ? `<div class="tg-hint">提示：${esc(q.hint)}</div>` : ''}`;
        return;
      }
      graded++;
      const ok = normalise(given) === normalise(q.answer);
      if (ok) right++; else wrong++;
      card.querySelector('.tg-input, .tg-option:has(input:checked)')?.classList.add(ok ? 'tg-right' : 'tg-wrong');
      result.innerHTML = `<div class="${ok ? 'tg-ok' : 'tg-bad'}">${ok ? '正确' : '错误'}</div>
        ${ok ? '' : `<div class="tg-answer">正确答案：${esc(q.answer)}</div>`}
        ${q.hint ? `<div class="tg-hint">提示：${esc(q.hint)}</div>` : ''}`;
    });
    app.querySelector('#tg-score').textContent = graded
      ? `客观题 ${right} / ${graded} 正确${wrong ? `，${wrong} 题需订正` : ''}；写作题请自评`
      : '写作题请对照参考答案自评';
  });
}

export async function testgenRoute(app, path) {
  const m = path.match(/^\/tools\/testgen\/(\d{4}-\d{2}-\d{2})$/);
  if (m) {
    await renderSet(app, m[1]);
    return;
  }
  await renderIndex(app);
}
