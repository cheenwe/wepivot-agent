// 编辑器扩展纯渲染与格式化辅助模块（零三方依赖，严格 HTML 转义）
'use strict';

function formatTokensShort(n) {
  const num = Math.max(0, Math.round(Number(n) || 0));
  if (num >= 1000000) return `${(num / 1000000).toFixed(2)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

function formatDurationShort(ms) {
  const val = Math.max(0, Math.round(Number(ms) || 0));
  if (!val) return '0s';
  const sec = Math.round(val / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem ? `${rem}s` : ''}`;
}

function esc(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(value) {
  if (!value) return '-';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}`;
}

// 轻量 Markdown 渲染：标题、列表（含嵌套）、表格、围栏代码块、引用、行内样式
function mdToHtml(markdown) {
  const src = String(markdown || '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return '';

  const blocks = [];
  let text = src.replace(/```([\w+-]*)[ \t]*\n([\s\S]*?)```/g, (_m, lang, code) => {
    const html = `<pre><code${lang ? ` class="lang-${esc(lang)}"` : ''}>${esc(code.replace(/\n$/, ''))}</code></pre>`;
    return `\u0000B${blocks.push(html) - 1}\u0000`;
  });

  const inline = (value) =>
    esc(value)
      .replace(/`([^`]+)`/g, (_m, code) => `<code>${code}</code>`)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/~~([^~]+)~~/g, '<del>$1</del>')
      .replace(/\[([^\]]+)\]\(([^()\s]+(?:\([^()]*\))?)\)/g, (_m, label, href) =>
        /^(https?:|mailto:)/i.test(href) ? `<a href="${href}">${label}</a>` : `${label}（${href}）`
      );

  const lines = text.split('\n');
  const out = [];
  let paragraph = [];
  let quote = [];
  let listRoots = [];
  let listStack = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    out.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
    paragraph = [];
  };
  const flushQuote = () => {
    if (!quote.length) return;
    out.push(`<blockquote>${quote.map(inline).join('<br>')}</blockquote>`);
    quote = [];
  };
  const renderList = (node) =>
    `<${node.tag}>${node.items
      .map((item) => `<li>${inline(item.text)}${item.children.map(renderList).join('')}</li>`)
      .join('')}</${node.tag}>`;
  const flushList = () => {
    if (!listRoots.length) return;
    out.push(listRoots.map(renderList).join(''));
    listRoots = [];
    listStack = [];
  };
  const flushAll = () => {
    flushParagraph();
    flushQuote();
    flushList();
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!trimmed) {
      flushAll();
      continue;
    }

    const token = trimmed.match(/^\u0000B(\d+)\u0000$/);
    if (token) {
      flushAll();
      out.push(blocks[Number(token[1])] || '');
      continue;
    }

    const next = (lines[i + 1] || '').trim();
    if (trimmed.includes('|') && /^\|?[\s:|-]*-[\s:|-]*\|?$/.test(next)) {
      flushAll();
      const cells = (row) =>
        row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const head = cells(trimmed);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(cells(lines[i]));
        i += 1;
      }
      i -= 1;
      out.push(
        `<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>` +
          `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
      );
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushAll();
      const level = Math.min(heading[1].length + 2, 6);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushAll();
      out.push('<hr>');
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      flushParagraph();
      flushList();
      quote.push(trimmed.replace(/^>\s?/, ''));
      continue;
    }
    flushQuote();

    const item = raw.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (item) {
      flushParagraph();
      const indent = Math.floor(item[1].replace(/\t/g, '  ').length / 2);
      const tag = /\d/.test(item[2]) ? 'ol' : 'ul';
      while (listStack.length && listStack[listStack.length - 1].indent > indent) listStack.pop();
      let parent = listStack.length ? listStack[listStack.length - 1] : null;
      if (parent && parent.indent === indent && parent.tag !== tag) {
        listStack.pop();
        parent = listStack.length ? listStack[listStack.length - 1] : null;
      }
      if (!parent || indent > parent.indent) {
        const node = { tag, indent, items: [] };
        if (parent) parent.items[parent.items.length - 1].children.push(node);
        else listRoots.push(node);
        listStack.push(node);
        node.items.push({ text: item[3], children: [] });
      } else {
        parent.items.push({ text: item[3], children: [] });
      }
      continue;
    }

    flushList();
    paragraph.push(trimmed);
  }
  flushAll();

  return out.join('\n').replace(/\u0000B(\d+)\u0000/g, (_m, index) => blocks[Number(index)] || '');
}

module.exports = {
  formatTokensShort,
  formatDurationShort,
  esc,
  fmtTime,
  mdToHtml
};
