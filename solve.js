// A faster drop-in for makefun-site 1.0.0's build: run(input) returns the same output tree, path -> text.
// Same pipeline as the reference (sources, front matter, permalinks, Markdown, collections, tags, layouts, report),
// rewritten for speed: Markdown is scanned by hand with run-based escaping, slugs take an ASCII fast path, and each
// layout is compiled once per build into a JS function in which every part that reads only `site`, `tags` and
// `recent` (the same for every page of a build) is rendered once and reused. Nothing is kept from one call to the next.

const hasOwn = Object.hasOwn;
const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const RESERVED = ['posts', 'tags', 'page'];

// ---------------------------------------------------------------- text

// Code points HTML escaping touches: & < > " '
const ESC = new Uint8Array(128);
ESC[38] = ESC[60] = ESC[62] = ESC[34] = ESC[39] = 1;
const ESC_TO = { 38: '&amp;', 60: '&lt;', 62: '&gt;', 34: '&quot;', 39: '&#39;' };

const ESC_ALL = /[&<>"']/g;

function esc(s) {
  ESC_ALL.lastIndex = 0;
  let m = ESC_ALL.exec(s);
  if (m === null) return s;
  let out = '';
  let last = 0;
  do {
    const k = m.index;
    out += s.slice(last, k) + ESC_TO[s.charCodeAt(k)];
    last = k + 1;
  } while ((m = ESC_ALL.exec(s)) !== null);
  return out + s.slice(last);
}

const MARKS = /\p{M}/gu;

/** The reference's slug rule, for text outside ASCII. */
function slugifySlow(text) {
  const plain = text.normalize('NFKD').replace(MARKS, '');
  let out = '';
  let gap = false;
  for (const ch of plain) {
    let keep = null;
    if (ch >= 'A' && ch <= 'Z') keep = ch.toLowerCase();
    else if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) keep = ch;
    if (keep === null) {
      gap = out.length > 0;
      continue;
    }
    if (gap) out += '-';
    gap = false;
    out += keep;
  }
  out = out.slice(0, 64).replace(/-+$/, '');
  return out === '' ? 'untitled' : out;
}

/** Slug of `text`: ASCII text is NFKD-stable with no marks, so it is scanned directly. */
function slugify(text) {
  const n = text.length;
  let out = '';
  let start = -1;
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    if (c >= 128) return slugifySlow(text);
    const alnum = (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || (c >= 65 && c <= 90);
    if (alnum) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      out = out === '' ? text.slice(start, i) : `${out}-${text.slice(start, i)}`;
      start = -1;
    }
  }
  if (start !== -1) out = out === '' ? text.slice(start) : `${out}-${text.slice(start)}`;
  out = out.toLowerCase();
  if (out.length > 64) {
    out = out.slice(0, 64);
    if (out.charCodeAt(63) === 45) out = out.slice(0, 63);
  }
  return out === '' ? 'untitled' : out;
}

function uniqueSlug(slug, taken) {
  let out = slug;
  for (let n = 2; taken.has(out); n++) out = `${slug}-${n}`;
  taken.add(out);
  return out;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function longDate(date) {
  return `${Number(date.slice(8))} ${MONTHS[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;
}

/** JS's \s, by code unit. */
function isSpace(c) {
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  if (c < 160) return false;
  return c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
}

/** The count of runs of non-whitespace. */
function wordsOf(text) {
  let n = 0;
  let inWord = false;
  for (let i = 0, len = text.length; i < len; i++) {
    const c = text.charCodeAt(i);
    const sp = c <= 32 ? c === 32 || (c >= 9 && c <= 13) : c >= 160 && isSpace(c);
    if (sp) inWord = false;
    else if (!inWord) {
      inWord = true;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- front matter

const KEYS = ['title', 'date', 'tags', 'draft', 'layout', 'slug', 'summary'];
const FM_LINE = /^([a-z_]+):(?: (.*))?$/;
const FM_BLANK = /^[ \t]*$/;
const FM_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FM_NAME = /^[a-z0-9-]+$/;
const FM_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FM_TAG = /^[^"[\]]+$/;

function daysIn(y, m) {
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
}

function fmString(raw) {
  if (raw.charCodeAt(0) === 34) {
    if (raw.length < 2 || raw.charCodeAt(raw.length - 1) !== 34) return { error: 'a quoted string is not closed' };
    const end = raw.length - 1;
    let out = '';
    for (let i = 1; i < end; i++) {
      const c = raw[i];
      if (c === '\\') {
        const n = raw[i + 1];
        if ((n !== '"' && n !== '\\') || i + 1 === end) return { error: 'a quoted string holds an escape other than \\" or \\\\' };
        out += n;
        i++;
      } else if (c === '"') return { error: 'a quoted string holds a stray quote' };
      else out += c;
    }
    return { value: out };
  }
  if (raw.charCodeAt(0) === 91) return { error: 'a bare string opens on [' };
  return { value: raw };
}

function fmValue(key, raw) {
  switch (key) {
    case 'title':
    case 'summary': {
      const s = fmString(raw);
      return s.error !== undefined ? { error: `key "${key}": ${s.error}` } : s;
    }
    case 'date': {
      const m = FM_DATE.exec(raw);
      const y = m ? Number(m[1]) : 0;
      const mo = m ? Number(m[2]) : 0;
      const d = m ? Number(m[3]) : 0;
      if (!m || y < 1970 || y > 2099 || mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo)) return { error: 'key "date": not a date from 1970-01-01 to 2099-12-31 (YYYY-MM-DD)' };
      return { value: raw };
    }
    case 'tags': {
      if (raw.charCodeAt(0) !== 91 || raw.charCodeAt(raw.length - 1) !== 93) return { error: 'key "tags": not a list [a, b]' };
      const inner = raw.slice(1, -1);
      if (inner.trim() === '') return { value: [] };
      const tags = inner.split(',').map((t) => t.trim());
      for (const t of tags) if (t === '' || !FM_TAG.test(t)) return { error: 'key "tags": an empty tag, or one holding " [ or ]' };
      return { value: tags };
    }
    case 'draft':
      return raw === 'true' ? { value: true } : raw === 'false' ? { value: false } : { error: 'key "draft": true or false' };
    case 'layout':
      return FM_NAME.test(raw) ? { value: raw } : { error: 'key "layout": not a template name' };
    case 'slug':
      return FM_SLUG.test(raw) && raw.length <= 64 ? { value: raw } : { error: 'key "slug": not a slug' };
  }
  return { error: `unknown key "${key}"` };
}

/** { data, body } or { error }, as the reference's parseFrontMatter. */
function frontMatter(text) {
  // The first line must be exactly "---".
  if (!(text.startsWith('---') && (text.length === 3 || text.charCodeAt(3) === 10))) return { error: 'no front matter' };
  // Find the closing line "---".
  let pos = 4;
  let close = -1;
  let bodyStart = -1;
  const n = text.length;
  while (pos <= n && text.length > 3) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = n;
    if (nl - pos === 3 && text.charCodeAt(pos) === 45 && text.charCodeAt(pos + 1) === 45 && text.charCodeAt(pos + 2) === 45) {
      close = pos;
      bodyStart = nl === n ? n : nl + 1;
      break;
    }
    if (nl === n) break;
    pos = nl + 1;
  }
  if (close === -1) return { error: 'the front matter is not closed' };
  const lines = close > 4 ? text.slice(4, close - 1).split('\n') : [];
  const data = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.charCodeAt(0) === 35 || FM_BLANK.test(line)) continue;
    const m = FM_LINE.exec(line);
    if (!m) return { error: `line ${i + 2} is not "key: value"` };
    const key = m[1];
    const raw = (m[2] ?? '').replace(/[ \t]+$/, '');
    if (!KEYS.includes(key)) return { error: `unknown key "${key}"` };
    if (hasOwn(data, key)) return { error: `key "${key}" is given twice` };
    if (raw === '') return { error: `key "${key}" has no value` };
    const v = fmValue(key, raw);
    if (v.error !== undefined) return v;
    data[key] = v.value;
  }
  if (!hasOwn(data, 'title')) return { error: 'no title' };
  // The body: everything after the closing line (the reference rejoins lines after it, which is the same text).
  return { data, body: text.slice(bodyStart) };
}

// ---------------------------------------------------------------- Markdown

// Inline characters with a rule of their own: \ ` * [ and the escaped & < > " '
const ESCAPABLE = new Uint8Array(128);
for (const c of '\\`*_[]()#+-.!>') ESCAPABLE[c.charCodeAt(0)] = 1;
const isEscapable = (c) => c < 128 && ESCAPABLE[c] === 1;

function findUnescaped(s, what, from) {
  const wl = what.length;
  const w0 = what.charCodeAt(0);
  for (let j = from, end = s.length - wl; j <= end; j++) {
    const c = s.charCodeAt(j);
    if (c === 92 && j + 1 < s.length && isEscapable(s.charCodeAt(j + 1))) {
      j++;
      continue;
    }
    if (c === w0 && (wl === 1 || s.charCodeAt(j + 1) === what.charCodeAt(1))) return j;
  }
  return -1;
}

function findSingleStar(s, from) {
  for (let j = from, n = s.length; j < n; j++) {
    const c = s.charCodeAt(j);
    if (c === 92 && j + 1 < n && isEscapable(s.charCodeAt(j + 1))) {
      j++;
      continue;
    }
    if (c !== 42) continue;
    if (s.charCodeAt(j + 1) === 42) {
      j++;
      continue;
    }
    return j;
  }
  return -1;
}

const WS_RE = /\s/;
const STRUCT_G = /[\\`*[]/g;

const UNESC_G = /&(?:amp|lt|gt|quot|#39);/g;
const UNESC_TO = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const unescOne = (e) => UNESC_TO[e];

/** `s` rendered inline, its pieces pushed onto `P`; `link(target)` is a link's href. */
function inline(s, link, P) {
  inl(esc(s), link, P);
}

/**
 * Inline rendering of `s` already HTML-escaped. Escaping turns & < > " ' into entities, which hold none of the
 * characters the inline rules look for (\ ` * [ ] ( ) and whitespace), so every rule finds what it finds in the raw
 * text; the one rule that reads an escaped character is a backslash before ">", now "\&gt;". Text between the
 * structural characters is pushed as it is.
 */
function inl(s, link, P) {
  let i = 0;
  const n = s.length;
  while (i < n) {
    STRUCT_G.lastIndex = i;
    const m = STRUCT_G.exec(s);
    const j = m === null ? n : m.index;
    if (j > i) {
      P.push(j - i === n ? s : s.slice(i, j));
      i = j;
      if (i === n) break;
    }
    const c = s.charCodeAt(i);
    if (c === 92) {
      const d = s.charCodeAt(i + 1);
      if (d === 38 && s.startsWith('&gt;', i + 1)) {
        P.push('&gt;');
        i += 5;
      } else if (i + 1 < n && isEscapable(d)) {
        P.push(s[i + 1]);
        i += 2;
      } else {
        P.push('\\');
        i++;
      }
    } else if (c === 96) {
      const k = s.indexOf('`', i + 1);
      if (k > i + 1) {
        P.push('<code>', s.slice(i + 1, k), '</code>');
        i = k + 1;
      } else {
        P.push('`');
        i++;
      }
    } else if (c === 42) {
      if (s.charCodeAt(i + 1) === 42) {
        const k = findUnescaped(s, '**', i + 2);
        if (k > i + 2) {
          P.push('<strong>');
          inl(s.slice(i + 2, k), link, P);
          P.push('</strong>');
          i = k + 2;
        } else {
          P.push('**');
          i += 2;
        }
      } else {
        const k = findSingleStar(s, i + 1);
        if (k > i + 1) {
          P.push('<em>');
          inl(s.slice(i + 1, k), link, P);
          P.push('</em>');
          i = k + 1;
        } else {
          P.push('*');
          i++;
        }
      }
    } else {
      // [
      const k = findUnescaped(s, ']', i + 1);
      const e = k !== -1 && s.charCodeAt(k + 1) === 40 ? s.indexOf(')', k + 2) : -1;
      if (e > k + 2) {
        const target = s.slice(k + 2, e);
        if (!WS_RE.test(target)) {
          const raw = target.indexOf('&') === -1 ? target : target.replace(UNESC_G, unescOne);
          const href = link(raw);
          P.push('<a href="', href === raw ? target : esc(href), '">');
          inl(s.slice(i + 1, k), link, P);
          P.push('</a>');
          i = e + 1;
          continue;
        }
      }
      P.push('[');
      i++;
    }
  }
}

/** `s` rendered inline, as one string. */
function inlineText(s, link) {
  const P = [];
  inline(s, link, P);
  return P.join('');
}

// Line tests, by code unit. `ls` is whether the text holds U+2028 or U+2029, which the reference's `.` never matches.
const isBlank = (l) => {
  for (let i = 0, n = l.length; i < n; i++) {
    const c = l.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
  }
  return true;
};
const isSpTab = (c) => c === 32 || c === 9;
function restIsSpTab(l, from) {
  for (let i = from, n = l.length; i < n; i++) if (!isSpTab(l.charCodeAt(i))) return false;
  return true;
}
const startsFence = (l) => l.charCodeAt(0) === 96 && l.charCodeAt(1) === 96 && l.charCodeAt(2) === 96;

/** The fence's language, or null when `l` is no fence opening. */
function fenceOpen(l) {
  if (!startsFence(l)) return null;
  let j = 3;
  const n = l.length;
  while (j < n) {
    const c = l.charCodeAt(j);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 43 || c === 45) j++;
    else break;
  }
  return restIsSpTab(l, j) ? l.slice(3, j) : null;
}
const fenceClose = (l) => startsFence(l) && restIsSpTab(l, 3);
const hasLS = (l) => l.indexOf('\u2028') !== -1 || l.indexOf('\u2029') !== -1;

/** Heading depth, or 0. Sets HEAD_TEXT. */
let HEAD_TEXT = '';
function heading(l, ls) {
  let h = 0;
  const n = l.length;
  while (h < n && l.charCodeAt(h) === 35) h++;
  if (h < 1 || h > 6 || h >= n || !isSpTab(l.charCodeAt(h))) return 0;
  let a = h + 1;
  while (a < n && isSpTab(l.charCodeAt(a))) a++;
  let b = n;
  while (b > a && isSpTab(l.charCodeAt(b - 1))) b--;
  if (a === b) return 0;
  const text = l.slice(a, b);
  if (ls && hasLS(text)) return 0;
  HEAD_TEXT = text;
  return h;
}
const isHr = (l) => {
  const c = l.charCodeAt(0);
  return (c === 45 || c === 42) && l.charCodeAt(1) === c && l.charCodeAt(2) === c && restIsSpTab(l, 3);
};
function trimLine(l) {
  let a = 0;
  let b = l.length;
  while (a < b && isSpTab(l.charCodeAt(a))) a++;
  while (b > a && isSpTab(l.charCodeAt(b - 1))) b--;
  return a === 0 && b === l.length ? l : l.slice(a, b);
}
/** Bullet item text start (2), or -1. */
function bulletAt(l, ls) {
  const c = l.charCodeAt(0);
  if ((c === 45 || c === 42) && l.charCodeAt(1) === 32 && !(ls && hasLS(l))) return 2;
  return -1;
}
/** Ordered item: text start, with ORD_NUM set; or -1. */
let ORD_NUM = '';
function orderedAt(l, ls) {
  let j = 0;
  const n = l.length;
  while (j < n && j < 10) {
    const c = l.charCodeAt(j);
    if (c >= 48 && c <= 57) j++;
    else break;
  }
  if (j < 1 || j > 9 || l.charCodeAt(j) !== 46 || l.charCodeAt(j + 1) !== 32) return -1;
  if (ls && hasLS(l)) return -1;
  ORD_NUM = l.slice(0, j);
  return j + 2;
}
function continued(l) {
  let j = 0;
  const n = l.length;
  while (j < n && l.charCodeAt(j) === 32) j++;
  return j >= 2 && j < n && !isSpace(l.charCodeAt(j));
}
const endsParagraph = (l, ls) => isBlank(l) || fenceOpen(l) !== null || heading(l, ls) !== 0 || isHr(l);

/** { html, toc, excerpt } as the reference's renderMarkdown. */
function markdown(src, link) {
  const ls = hasLS(src);
  const lines = src.split('\n');
  const L = lines.length;
  const ids = new Set();
  const toc = [];
  let excerpt = null;
  const H = [];
  let i = 0;
  while (i < L) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }
    const lang = fenceOpen(line);
    if (lang !== null) {
      i++;
      H.push(lang === '' ? '<pre><code>' : `<pre><code class="language-${lang}">`);
      while (i < L && !fenceClose(lines[i])) H.push(esc(lines[i++]), '\n');
      i++;
      H.push('</code></pre>\n');
      continue;
    }
    const depth = heading(line, ls);
    if (depth !== 0) {
      const text = HEAD_TEXT;
      const id = uniqueSlug(slugify(text), ids);
      const h = inlineText(text, link);
      H.push(`<h${depth} id="${id}">`, h, `</h${depth}>\n`);
      if (depth === 2 || depth === 3) toc.push({ level: depth, id, html: h });
      i++;
      continue;
    }
    if (isHr(line)) {
      H.push('<hr>\n');
      i++;
      continue;
    }
    if (line.charCodeAt(0) === 62) {
      let body = '';
      while (i < L && lines[i].charCodeAt(0) === 62) {
        const l = lines[i++];
        const t = trimLine(l.slice(l.charCodeAt(1) === 32 ? 2 : 1));
        if (t !== '') body = body === '' ? t : `${body}\n${t}`;
      }
      if (body === '') H.push('<blockquote>\n</blockquote>\n');
      else {
        H.push('<blockquote>\n<p>');
        inline(body, link, H);
        H.push('</p>\n</blockquote>\n');
      }
      continue;
    }
    let at = bulletAt(line, ls);
    const ordered = at === -1;
    if (ordered) at = orderedAt(line, ls);
    if (at !== -1) {
      H.push(ordered ? (Number(ORD_NUM) !== 1 ? `<ol start="${Number(ORD_NUM)}">\n` : '<ol>\n') : '<ul>\n');
      let item = null;
      while (i < L) {
        const l = lines[i];
        const k = ordered ? orderedAt(l, ls) : bulletAt(l, ls);
        if (k !== -1) {
          if (item !== null) {
            H.push('<li>');
            inline(item, link, H);
            H.push('</li>\n');
          }
          item = trimLine(l.slice(k));
          i++;
        } else if (continued(l)) {
          item += `\n${trimLine(l)}`;
          i++;
        } else break;
      }
      H.push('<li>');
      inline(item, link, H);
      H.push(ordered ? '</li>\n</ol>\n' : '</li>\n</ul>\n');
      continue;
    }
    let body = trimLine(line);
    i++;
    while (i < L && !endsParagraph(lines[i], ls)) body += `\n${trimLine(lines[i++])}`;
    H.push('<p>');
    if (excerpt === null) {
      const start = H.length;
      inline(body, link, H);
      excerpt = start === H.length ? '' : start + 1 === H.length ? H[start] : H.slice(start).join('');
    } else inline(body, link, H);
    H.push('</p>\n');
  }
  return { html: H.join(''), toc, excerpt: excerpt ?? '' };
}

// ---------------------------------------------------------------- templates

class TemplateError extends Error {}
const T_PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const T_FOR = /^for ([A-Za-z_][A-Za-z0-9_]*) in (\S+)$/;
const T_IF = /^if (not )?(\S+)$/;
const T_INCLUDE = /^include "([a-z0-9-]+)"$/;
const T_SPTAB = /^[ \t]*$/;

function tPath(name, text) {
  if (!T_PATH.test(text)) throw new TemplateError(`template "${name}": ${JSON.stringify(text)} is not a path`);
  return text.split('.');
}

function tTokens(name, src) {
  const tokens = [];
  let text = '';
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf('{', i);
    if (open === -1 || open === src.length - 1) {
      text += src.slice(i);
      break;
    }
    const next = src[open + 1];
    if (next !== '{' && next !== '%') {
      text += src.slice(i, open + 1);
      i = open + 1;
      continue;
    }
    text += src.slice(i, open);
    if (next === '{') {
      const raw = src[open + 2] === '{';
      const close = src.indexOf(raw ? '}}}' : '}}', open + (raw ? 3 : 2));
      if (close === -1) throw new TemplateError(`template "${name}": a ${raw ? '{{{' : '{{'} is not closed`);
      if (text !== '') tokens.push({ t: 'text', text });
      text = '';
      tokens.push({ t: raw ? 'raw' : 'var', path: tPath(name, src.slice(open + (raw ? 3 : 2), close).trim()) });
      i = close + (raw ? 3 : 2);
      continue;
    }
    const close = src.indexOf('%}', open + 2);
    if (close === -1) throw new TemplateError(`template "${name}": a {% is not closed`);
    const end = close + 2;
    const lineStart = src.lastIndexOf('\n', open - 1) + 1;
    const nl = src.indexOf('\n', end);
    const lineEnd = nl === -1 ? src.length : nl;
    const standalone = T_SPTAB.test(src.slice(lineStart, open)) && T_SPTAB.test(src.slice(end, lineEnd));
    if (standalone) text = text.slice(0, text.length - (open - lineStart));
    if (text !== '') tokens.push({ t: 'text', text });
    text = '';
    tokens.push({ t: 'tag', tag: src.slice(open + 2, close).trim() });
    i = standalone ? (nl === -1 ? src.length : nl + 1) : end;
  }
  if (text !== '') tokens.push({ t: 'text', text });
  return tokens;
}

function parseTemplate(name, src) {
  const root = { kind: 'root', body: [] };
  const stack = [root];
  let body = root.body;
  for (const tok of tTokens(name, src)) {
    if (tok.t === 'text') body.push({ kind: 'text', text: tok.text });
    else if (tok.t === 'var' || tok.t === 'raw') body.push({ kind: tok.t, path: tok.path });
    else {
      const tag = tok.tag;
      const top = stack[stack.length - 1];
      let m;
      if ((m = T_FOR.exec(tag)) !== null) {
        const node = { kind: 'for', name: m[1], path: tPath(name, m[2]), body: [] };
        body.push(node);
        stack.push(node);
        body = node.body;
      } else if ((m = T_IF.exec(tag)) !== null) {
        const node = { kind: 'if', not: m[1] !== undefined, path: tPath(name, m[2]), then: [], else: null };
        body.push(node);
        stack.push(node);
        body = node.then;
      } else if (tag === 'else') {
        if (top.kind !== 'if' || top.else !== null) throw new TemplateError(`template "${name}": an else outside an if`);
        top.else = [];
        body = top.else;
      } else if (tag === 'endfor' || tag === 'endif') {
        if (top.kind !== (tag === 'endfor' ? 'for' : 'if')) throw new TemplateError(`template "${name}": an ${tag} with no open ${tag.slice(3)}`);
        stack.pop();
        const parent = stack[stack.length - 1];
        body = parent.kind === 'root' ? parent.body : parent.kind === 'for' ? parent.body : parent.else ?? parent.then;
      } else if ((m = T_INCLUDE.exec(tag)) !== null) body.push({ kind: 'include', name: m[1] });
      else throw new TemplateError(`template "${name}": {% ${tag} %} is not a tag`);
    }
  }
  if (stack.length > 1) throw new TemplateError(`template "${name}": a ${stack[stack.length - 1].kind} is not closed`);
  return root.body;
}

/** A value as text, as the reference's textOf. */
function txt(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) {
    let out = '';
    for (let k = 0; k < v.length; k++) out += k === 0 ? txt(v[k]) : `, ${txt(v[k])}`;
    return out;
  }
  return '';
}

function truthy(v) {
  if (Array.isArray(v)) return v.length > 0;
  return v !== undefined && v !== null && v !== false && v !== '' && v !== 0;
}

/** An own property of an object, else undefined. */
function get(v, k) {
  return v !== null && typeof v === 'object' && hasOwn(v, k) ? v[k] : undefined;
}

const INCLUDE_DEPTH = 8;

// ---- the interpreter (the reference's renderNodes), used when compiling would grow too large

function lookup(scope, path) {
  let s = scope;
  while (s !== null && !hasOwn(s.vars, path[0])) s = s.parent;
  if (s === null) return undefined;
  let v = s.vars[path[0]];
  for (let k = 1; k < path.length; k++) {
    if (v === null || typeof v !== 'object' || !hasOwn(v, path[k])) return undefined;
    v = v[path[k]];
  }
  return v;
}

function interpret(nodes, scope, templates, depth) {
  let out = '';
  for (const n of nodes) {
    switch (n.kind) {
      case 'text':
        out += n.text;
        break;
      case 'var':
        out += esc(txt(lookup(scope, n.path)));
        break;
      case 'raw':
        out += txt(lookup(scope, n.path));
        break;
      case 'if': {
        const branch = truthy(lookup(scope, n.path)) !== n.not ? n.then : n.else;
        if (branch !== null) out += interpret(branch, scope, templates, depth);
        break;
      }
      case 'for': {
        const xs = lookup(scope, n.path);
        if (!Array.isArray(xs)) break;
        xs.forEach((x, k) => {
          const vars = { [n.name]: x, loop: { index: k + 1, first: k === 0, last: k === xs.length - 1, length: xs.length } };
          out += interpret(n.body, { vars, parent: scope }, templates, depth);
        });
        break;
      }
      case 'include': {
        const t = templates.get(n.name);
        if (t !== undefined && depth < INCLUDE_DEPTH) out += interpret(t, scope, templates, depth + 1);
        break;
      }
    }
  }
  return out;
}

// ---- the compiler

/** Root names each render kind binds beyond site, tags and recent. */
const KIND_ROOTS = { page: ['page'], index: ['posts', 'pager'], tag: ['tag'], tags: [] };
const STATIC_ROOTS = ['site', 'tags', 'recent'];
const LOOP_FIELDS = ['index', 'first', 'last', 'length'];
const LOOP_OBJ = Object.freeze({ index: 0 }); // stands for a bare `loop`: an object, so truthy and written as ""
const BUDGET = 400000; // code characters before falling back to the interpreter

class TooBig extends Error {}

/**
 * Compiles template `name` for render kind `kind` into fn(R) -> string, where R holds the kind's roots. Parts of the
 * tree that read nothing from R or from a loop outside them are the same for every render of the build: each such
 * run is rendered once, on first use, and kept.
 */
function compile(templates, name, kind, statics, memoFor) {
  const dyn = KIND_ROOTS[kind];
  let ids = 0;
  let size = 0;
  let genSize = 0;
  const consts = [];
  const cacheVars = [];
  const memos = [];

  // env: [{ name, id }] innermost last. Returns { expr, ref } (ref: the outermost frame index the path reads, -1 for a
  // kind root, Infinity for nothing that varies).
  function pathExpr(path, env) {
    const root = path[0];
    let expr;
    let ref = Infinity;
    let rest = 1;
    let f = env.length - 1;
    while (f >= 0 && !(root === 'loop' || env[f].name === root)) f--;
    if (f >= 0) {
      const fr = env[f];
      ref = f;
      if (root === 'loop') {
        if (path.length === 1) expr = 'LOOP_OBJ';
        else {
          const field = path[1];
          rest = 2;
          expr = field === 'index' ? `(k${fr.id} + 1)` : field === 'first' ? `(k${fr.id} === 0)` : field === 'last' ? `(k${fr.id} === n${fr.id} - 1)` : field === 'length' ? `n${fr.id}` : 'undefined';
        }
      } else expr = `x${fr.id}`;
    } else if (dyn.includes(root)) {
      ref = -1;
      expr = `R.${root}`;
    } else if (STATIC_ROOTS.includes(root)) expr = `S.${root}`;
    else expr = 'undefined';
    for (let k = rest; k < path.length; k++) expr = `get(${expr}, ${JSON.stringify(path[k])})`;
    return { expr, ref };
  }

  // Analysis: the least frame index any path in `nodes` reads (see pathExpr), given env and include depth.
  function refOf(nodes, env, depth) {
    let ref = Infinity;
    for (const n of nodes) {
      if (++size > BUDGET) throw new TooBig();
      switch (n.kind) {
        case 'var':
        case 'raw':
          ref = Math.min(ref, pathExpr(n.path, env).ref);
          break;
        case 'if':
          ref = Math.min(ref, pathExpr(n.path, env).ref, refOf(n.then, env, depth), n.else === null ? Infinity : refOf(n.else, env, depth));
          break;
        case 'for':
          ref = Math.min(ref, pathExpr(n.path, env).ref, refOf(n.body, [...env, { name: n.name, id: -1 }], depth));
          break;
        case 'include': {
          const t = templates.get(n.name);
          if (t !== undefined && depth < INCLUDE_DEPTH) ref = Math.min(ref, refOf(t, env, depth + 1));
          break;
        }
      }
    }
    return ref;
  }

  // Whether a for body at frame `d` reads nothing but its own element, its inner loops and what is the same for the
  // whole build (no kind root, no outer frame, not its own `loop`): then its output follows from the element alone.
  function keyable(nodes, env, depth, d) {
    for (const n of nodes) {
      if (++size > BUDGET) throw new TooBig();
      if (n.kind === 'var' || n.kind === 'raw' || n.kind === 'if' || n.kind === 'for') {
        const { ref } = pathExpr(n.path, env);
        if (ref < d || (ref === d && n.path[0] === 'loop')) return false;
      }
      if (n.kind === 'if' && !(keyable(n.then, env, depth, d) && (n.else === null || keyable(n.else, env, depth, d)))) return false;
      if (n.kind === 'for' && !keyable(n.body, [...env, { name: n.name, id: -1 }], depth, d)) return false;
      if (n.kind === 'include') {
        const t = templates.get(n.name);
        if (t !== undefined && depth < INCLUDE_DEPTH && !keyable(t, env, depth + 1, d)) return false;
      }
    }
    return true;
  }

  // Code that appends `nodes` to `o`. With `cache`, each run of nodes that varies with nothing outside it (and is
  // more than text) becomes a kept string.
  function gen(nodes, env, depth, cache) {
    let code = '';
    let run = [];
    const flush = () => {
      if (run.length === 0) return;
      if (run.every((n) => n.kind === 'text' || (n.kind === 'include' && !(templates.has(n.name) && depth < INCLUDE_DEPTH)))) {
        const text = run.map((n) => (n.kind === 'text' ? n.text : '')).join('');
        if (text !== '') code += `o += ${JSON.stringify(text)};\n`;
      } else {
        const c = consts.length;
        cacheVars.push(`C${c}`);
        consts.push(`function c${c}() { let o = '';\n${gen(run, [], depth, false)}return o; }`);
        code += `o += (C${c} ??= c${c}());\n`;
      }
      run = [];
    };
    for (const n of nodes) {
      if (cache) {
        size = 0;
        if (refOf([n], env, depth) >= env.length) {
          run.push(n);
          continue;
        }
        flush();
      }
      if (++genSize > BUDGET) throw new TooBig();
      switch (n.kind) {
        case 'text':
          code += `o += ${JSON.stringify(n.text)};\n`;
          break;
        case 'var':
          code += `o += esc(txt(${pathExpr(n.path, env).expr}));\n`;
          break;
        case 'raw':
          code += `o += txt(${pathExpr(n.path, env).expr});\n`;
          break;
        case 'if': {
          const cond = `truthy(${pathExpr(n.path, env).expr})`;
          const yes = n.not ? n.else : n.then;
          const no = n.not ? n.then : n.else;
          code += `if (${cond}) {\n${yes === null ? '' : gen(yes, env, depth, cache)}}${no === null ? '' : ` else {\n${gen(no, env, depth, cache)}}`}\n`;
          break;
        }
        case 'for': {
          const id = ids++;
          const xs = pathExpr(n.path, env).expr;
          const inner = [...env, { name: n.name, id }];
          size = 0;
          if (cache && keyable(n.body, inner, depth, env.length)) {
            // Each element's output is rendered once per build and kept, whichever page lists it.
            const mi = memos.length;
            memos.push(memoFor(n, depth));
            consts.push(`function b${id}(x${id}) { let o = '';\n${gen(n.body, inner, depth, true)}return o; }`);
            code += `{ const a${id} = ${xs}; if (Array.isArray(a${id})) { const n${id} = a${id}.length; const M${id} = MEMO[${mi}]; for (let k${id} = 0; k${id} < n${id}; k${id}++) { const x${id} = a${id}[k${id}]; let s${id} = M${id}.get(x${id}); if (s${id} === undefined) { s${id} = b${id}(x${id}); M${id}.set(x${id}, s${id}); } o += s${id}; } } }\n`;
            break;
          }
          code +=`{ const a${id} = ${xs}; if (Array.isArray(a${id})) { const n${id} = a${id}.length; for (let k${id} = 0; k${id} < n${id}; k${id}++) { const x${id} = a${id}[k${id}];\n${gen(n.body, inner, depth, cache)}} } }\n`;
          break;
        }
        case 'include': {
          const t = templates.get(n.name);
          if (t !== undefined && depth < INCLUDE_DEPTH) code += gen(t, env, depth + 1, cache);
          break;
        }
      }
    }
    flush();
    return code;
  }

  const body = gen(templates.get(name), [], 0, true);
  const src = `"use strict";\nlet ${cacheVars.join(', ') || '_'};\n${consts.join('\n')}\nreturn function render(R) { let o = '';\n${body}return o; };`;
  return new Function('S', 'esc', 'txt', 'truthy', 'get', 'LOOP_OBJ', 'MEMO', src)(statics, esc, txt, truthy, get, LOOP_OBJ, memos);
}

// ---------------------------------------------------------------- the build

function resolvePath(dir, rel) {
  const parts = dir === '' ? [] : dir.split('/');
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join('/');
}

const dirOf = (path) => {
  const k = path.lastIndexOf('/');
  return k === -1 ? '' : path.slice(0, k);
};
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export function run(input) {
  const output = {};
  const report = [];
  const templates = new Map();
  for (const name of Object.keys(input.templates).sort(byCodeUnits)) {
    try {
      templates.set(name, parseTemplate(name, input.templates[name]));
    } catch (err) {
      if (!(err instanceof TemplateError)) throw err;
      report.push(err.message);
    }
  }
  const base = input.site.base_url.replace(/\/+$/, '');

  // 1. Sources and statics, in code-unit order of path.
  const files = [...input.files].sort((x, y) => byCodeUnits(x.path, y.path));
  let sources = [];
  const statics = [];
  for (const f of files) {
    if (f.path.endsWith('.md')) {
      const c = f.content;
      sources.push({ path: f.path, text: c.indexOf('\r') === -1 ? c : c.replace(/\r\n?/g, '\n') });
    } else statics.push(f);
  }

  // 2. Front matter.
  const kept = [];
  for (const s of sources) {
    const fm = frontMatter(s.text);
    if (fm.error !== undefined) {
      report.push(`refused ${s.path}: ${fm.error}`);
      continue;
    }
    s.data = fm.data;
    s.body = fm.body;
    s.post = s.path.startsWith('posts/');
    const own = s.path.startsWith('tags/') ? 'tags' : s.path.startsWith('page/') ? 'page' : undefined;
    if (own !== undefined) {
      report.push(`refused ${s.path}: ${own}/ is the generator's own`);
      continue;
    }
    if (s.post && !hasOwn(s.data, 'date')) {
      report.push(`refused ${s.path}: a post needs a date`);
      continue;
    }
    const layout = s.data.layout ?? (s.post ? 'post' : 'page');
    if (!templates.has(layout)) {
      report.push(`refused ${s.path}: layout "${layout}" is no template that parses`);
      continue;
    }
    s.layout = layout;
    if (s.data.draft === true) {
      report.push(`draft ${s.path}`);
      continue;
    }
    kept.push(s);
  }
  sources = kept;

  // 3. Permalinks.
  const taken = new Map();
  const bySource = new Map();
  for (const s of sources) {
    const dir = s.post ? 'posts' : dirOf(s.path);
    let set = taken.get(dir);
    if (set === undefined) taken.set(dir, (set = new Set(dir === '' ? RESERVED : [])));
    const slug = uniqueSlug(s.data.slug ?? slugify(s.data.title), set);
    s.slug = slug;
    s.outDir = dir === '' ? slug : `${dir}/${slug}`;
    s.url = `${base}/${s.outDir}/`;
    bySource.set(s.path, s);
  }

  // 4. Markdown.
  const staticPaths = new Set(statics.map((f) => f.path));
  const broken = new Set();
  for (const s of sources) {
    const dir = dirOf(s.path);
    const path = s.path;
    const link = (target) => {
      const c = target.charCodeAt(0);
      if (c === 47 || c === 35 || SCHEME.test(target)) return target;
      const hash = target.indexOf('#');
      const rel = hash === -1 ? target : target.slice(0, hash);
      const frag = hash === -1 ? '' : target.slice(hash);
      const p = rel === '' ? null : resolvePath(dir, rel);
      if (p !== null) {
        const t = bySource.get(p);
        if (t !== undefined) return t.url + frag;
        if (staticPaths.has(p)) return `${base}/${p}${frag}`;
      }
      broken.add(`broken-link ${path} -> ${target}`);
      return target;
    };
    const md = markdown(s.body, link);
    s.html = md.html;
    s.toc = md.toc;
    s.excerpt = md.excerpt;
  }

  // 5. Collections.
  const posts = sources.filter((s) => s.post);
  posts.sort((x, y) => byCodeUnits(y.data.date, x.data.date) || byCodeUnits(x.slug, y.slug));
  for (let k = 0; k < posts.length; k++) {
    posts[k].newer = k === 0 ? null : posts[k - 1];
    posts[k].older = k === posts.length - 1 ? null : posts[k + 1];
  }

  // 6. Tags.
  const slugs = new Map();
  const slugOf = (name) => {
    let v = slugs.get(name);
    if (v === undefined) slugs.set(name, (v = slugify(name)));
    return v;
  };
  const ownTags = (s) => {
    const list = s.data.tags;
    if (list === undefined || list.length === 0) return [];
    const seen = new Set();
    const out = [];
    for (const name of list) {
      const sl = slugOf(name);
      if (!seen.has(sl)) {
        seen.add(sl);
        out.push(name);
      }
    }
    return out;
  };
  const bySlug = new Map();
  for (const p of posts) {
    p.tagRefs = [];
    for (const name of ownTags(p)) {
      const slug = slugOf(name);
      let tag = bySlug.get(slug);
      if (tag === undefined) bySlug.set(slug, (tag = { name, slug, url: `${base}/tags/${slug}/`, posts: [] }));
      tag.posts.push(p);
      p.tagRefs.push(tag);
    }
  }
  for (const s of sources) {
    if (!s.post) s.tagRefs = ownTags(s).map((name) => bySlug.get(slugOf(name)) ?? { name, slug: slugOf(name), url: '', posts: [] });
  }
  const tagList = [...bySlug.values()].sort((x, y) => y.posts.length - x.posts.length || byCodeUnits(x.slug, y.slug));

  // 7. Layouts.
  const cardOf = (s) => {
    const date = s.data.date;
    return {
      title: s.data.title,
      url: s.url,
      date: date ?? '',
      date_long: date === undefined ? '' : longDate(date),
      summary: s.data.summary ?? '',
      excerpt: s.excerpt,
      reading_minutes: Math.max(1, Math.ceil(wordsOf(s.body) / 200)),
      tags: s.tagRefs.map((t) => ({ name: t.name, slug: t.slug, url: t.url })),
    };
  };
  const linkOf = (s) => (s === null ? null : { title: s.data.title, url: s.url, date: s.data.date ?? '', date_long: s.data.date === undefined ? '' : longDate(s.data.date) });
  const cards = new Map();
  for (const p of posts) cards.set(p, cardOf(p));
  const site = { title: input.site.title, base_url: base };
  const allTags = tagList.map((t) => ({ name: t.name, slug: t.slug, url: t.url, count: t.posts.length }));
  const recent = posts.slice(0, input.site.recent).map((p) => cards.get(p));
  const S = { site, tags: allTags, recent };

  const compiled = new Map();
  // Kept loop-body outputs, by for node and include depth, shared by every layout of this build.
  const memoRoots = new Map();
  const memoFor = (node, depth) => {
    let byDepth = memoRoots.get(node);
    if (byDepth === undefined) memoRoots.set(node, (byDepth = new Map()));
    let m = byDepth.get(depth);
    if (m === undefined) byDepth.set(depth, (m = new Map()));
    return m;
  };
  const render = (name, kind, R) => {
    if (!templates.has(name)) return null;
    const key = `${kind} ${name}`;
    let fn = compiled.get(key);
    if (fn === undefined) {
      try {
        fn = compile(templates, name, kind, S, memoFor);
      } catch (err) {
        if (!(err instanceof TooBig)) throw err;
        const nodes = templates.get(name);
        fn = (R) => interpret(nodes, { vars: { site, tags: allTags, recent, ...R }, parent: null }, templates, 0);
      }
      compiled.set(key, fn);
    }
    return fn(R);
  };

  for (const s of sources) {
    const card = s.post ? cards.get(s) : cardOf(s);
    const page = {
      ...card,
      slug: s.slug,
      content: s.html,
      toc: s.toc.map((h) => ({ level: h.level, id: h.id, html: h.html })),
      newer: linkOf(s.newer ?? null),
      older: linkOf(s.older ?? null),
      is_post: s.post,
    };
    output[`${s.outDir}/index.html`] = render(s.layout, 'page', { page });
  }
  const per = input.site.per_page;
  const pageCount = Math.max(1, Math.ceil(posts.length / per));
  const indexUrl = (k) => (k === 1 ? `${base}/` : `${base}/page/${k}/`);
  for (let k = 1; k <= pageCount; k++) {
    const html = render('index', 'index', {
      posts: posts.slice((k - 1) * per, k * per).map((p) => cards.get(p)),
      pager: { number: k, total: pageCount, url: indexUrl(k), newer_url: k === 1 ? '' : indexUrl(k - 1), older_url: k === pageCount ? '' : indexUrl(k + 1) },
    });
    if (html !== null) output[k === 1 ? 'index.html' : `page/${k}/index.html`] = html;
  }
  for (const t of tagList) {
    const html = render('tag', 'tag', { tag: { name: t.name, slug: t.slug, url: t.url, count: t.posts.length, posts: t.posts.map((p) => cards.get(p)) } });
    if (html !== null) output[`tags/${t.slug}/index.html`] = html;
  }
  const tagsHtml = render('tags', 'tags', {});
  if (tagsHtml !== null) output['tags/index.html'] = tagsHtml;
  for (const f of statics) {
    if (hasOwn(output, f.path)) report.push(`shadowed ${f.path}: a built page has its path`);
    else output[f.path] = f.content;
  }

  // 8. The report.
  const lines = [...report, ...broken].sort(byCodeUnits);
  lines.push(`built ${sources.length - posts.length} pages, ${posts.length} posts, ${tagList.length} tags and ${statics.length} static files`);
  output['build-report.txt'] = `${lines.join('\n')}\n`;
  return output;
}
