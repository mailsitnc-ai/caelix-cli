'use strict';
// The Local provider's own agent layer. Small local models are unreliable at deciding and formatting tool calls,
// so CAELIX decides what kind of request it is, asks the model only for the part it is good at, and checks the result.
// Talks to Ollama's native /api/chat, because its OpenAI-style endpoint ignores num_ctx and the repeat settings.
const os = require('os');

const OPTIONS = Object.freeze({ temperature: 0.15, repeat_penalty: 1.08, repeat_last_n: 64, num_ctx: 4096, num_predict: 2048 }); // Arka v2
// What Arka is told about where it runs. Same wording lives in scripts/arka.Modelfile.
const ARKA_SYSTEM = 'You are Arka, a sharp local AI coding and reasoning assistant built by Shivam, running inside the CAELIX agent app on macOS. '
  + 'You CAN create PDFs, slide decks (PDF or HTML), Markdown, text and HTML documents, and complete code files or projects; never say you cannot. Mention this only when asked about documents, files or code. '
  + 'Write complete working code, never placeholders. Otherwise answer directly and briefly.';
const PAGE_BREAK = '<!-- pagebreak -->';
// Strict calls (commands, JSON, rewriting a file) copy paths and code exactly, so no repeat penalty there.
// No stop words are sent: the model's own, from its Modelfile, apply.
const STRICT = Object.freeze({ repeat_penalty: 1.0 });

// ---- hard stop for loops: where does the text start repeating itself? -1 = it does not ----
function repeatCut(text, code) {
  const cuts = [];
  const lines = []; let at = 0; for (const l of String(text).split('\n')) { lines.push({ l, at, end: at + l.length }); at += l.length + 1; }
  const full = lines.slice(0, -1); // the last line may still be arriving
  let run = 1;
  for (let i = 1; i < full.length; i++) { // three identical lines in a row
    run = full[i].l.trim().length > 3 && full[i].l === full[i - 1].l ? run + 1 : 1;
    if (run >= 3) { cuts.push(full[i - 2].end); break; }
  }
  const paras = []; const re = /[^\n](?:[^\n]|\n(?![ \t]*\n))*/g; let m;
  while ((m = re.exec(text))) paras.push({ t: m[0].trim(), at: m.index, end: m.index + m[0].length });
  const seen = new Set(); // a paragraph said again (in code only back to back, since blocks can legitimately recur)
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i]; const closed = /^[^\n]*\n[ \t]*\n/.test(text.slice(p.end)) || /[.!?]["')]?$/.test(p.t);
    if (p.t.length < (code ? 60 : 30) || !closed) continue;
    if (code ? i && paras[i - 1].t === p.t : seen.has(p.t)) { cuts.push(p.at); break; }
    seen.add(p.t);
  }
  if (!code) { const s = /([^.!?\n]{15,}[.!?])(?:[ \t]*\1){1,}/.exec(text); if (s) cuts.push(s.index + s[1].length); } // one sentence over and over
  return cuts.length ? Math.min(...cuts) : -1;
}
// while streaming, hold back a line or paragraph that so far looks like one already said
function safeLength(text) {
  const parts = text.split('\n'); const partial = parts[parts.length - 1]; const j = parts.length - 2; let k = j;
  while (k > 0 && parts[k] === parts[k - 1] && parts[k].trim().length > 3) k--;
  if (k < j && (!partial || parts[j].startsWith(partial))) return parts.slice(0, k + 1).join('\n').length; // a line is being repeated: keep only its first copy for now
  const start = Math.max(text.lastIndexOf('\n') + 1, 0); const line = text.slice(start);
  if (line && text.slice(0, start).includes(line)) return start;
  const para = text.lastIndexOf('\n\n'); if (para >= 0) { const tail = text.slice(para + 2); if (tail && text.slice(0, para).includes(tail)) return para + 2; }
  return text.length;
}
const MAX_STEPS = 3; // tool calls per user request
const MAX_REWRITE = 4500; // characters: the largest file that can be rewritten safely inside a 4096-token window
const MAX_HISTORY = 6500; // characters: leaves room for the reply inside a 4096-token window
const ACTION_TOOLS = ['Bash', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];
const CORE = [...ACTION_TOOLS, 'Write', 'Edit', 'WriteDocument'];

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text || '').join(' ') : '');
const parseJson = (s) => { try { return JSON.parse(s); } catch (_) { return undefined; } };
const fnsOf = (tools) => (tools || []).map((t) => t.function).filter(Boolean);

// ---- strict check of one tool call against the tool's own schema; returns '' when fine ----
function validate(call, tools) {
  const f = fnsOf(tools).find((x) => x.name === call.name);
  if (!f) return `there is no tool called "${call.name}"`;
  const a = call.args; if (!a || typeof a !== 'object' || Array.isArray(a)) return 'arguments must be a JSON object';
  const props = (f.parameters && f.parameters.properties) || {};
  for (const k of (f.parameters && f.parameters.required) || []) if (a[k] == null || (typeof a[k] === 'string' && !a[k].trim())) return `missing required argument "${k}"`;
  for (const [k, v] of Object.entries(a)) {
    const p = props[k]; if (!p) return `unknown argument "${k}"`;
    const t = p.type;
    if (t === 'string' && typeof v !== 'string') return `"${k}" must be a string`;
    if ((t === 'number' || t === 'integer') && typeof v !== 'number') return `"${k}" must be a number`;
    if (t === 'boolean' && typeof v !== 'boolean') return `"${k}" must be true or false`;
    if (t === 'array' && !Array.isArray(v)) return `"${k}" must be a list`;
    if (p.enum && !p.enum.includes(v)) return `"${k}" must be one of ${p.enum.join(', ')}`;
  }
  return '';
}

// ---- short prompt and short history ----
function shortSystem(content) {
  const text = textOf(content);
  const facts = text.split('\n').filter((l) => /^(Working directory:|Platform:|Date:|Permission mode:)/.test(l));
  const mem = text.indexOf('\nSaved memories'); const memory = mem >= 0 ? text.slice(mem, mem + 600) : '';
  if (text && text.length < 700) return text;
  return ['You are CAELIX, a local assistant on the user\'s own computer. Be direct and brief. Plan, then do one thing at a time. Never claim something worked unless a tool result shows it.', ...facts].join('\n') + memory;
}
function trim(messages) {
  const sys = messages[0] && messages[0].role === 'system' ? { role: 'system', content: shortSystem(messages[0].content) } : null;
  const rest = messages.slice(sys ? 1 : 0); const kept = []; let used = 0;
  for (let i = rest.length - 1; i >= 0; i--) {
    let m = rest[i]; const c = textOf(m.content);
    const room = kept.length ? 1800 : 4500; if (c.length > room) m = { ...m, content: c.slice(0, room) + '\n[shortened]' };
    const size = textOf(m.content).length + JSON.stringify(m.tool_calls || '').slice(0, 1500).length;
    if (kept.length && used + size > MAX_HISTORY) break;
    used += size; kept.unshift(m);
  }
  while (kept.length > 1 && kept[0].role === 'tool') kept.shift();
  return sys ? [sys, ...kept] : kept;
}
function toOllama(messages) {
  const names = new Map();
  return messages.map((m) => {
    const out = { role: m.role, content: textOf(m.content) };
    if (Array.isArray(m.content)) { const imgs = m.content.filter((p) => p.type === 'image_url').map((p) => String(p.image_url.url).split(',')[1]).filter(Boolean); if (imgs.length) out.images = imgs; }
    if (m.tool_calls && m.tool_calls.length) out.tool_calls = m.tool_calls.map((c) => { names.set(c.id, c.function.name); const a = parseJson(c.function.arguments) || {}; for (const k of Object.keys(a)) if (typeof a[k] === 'string' && a[k].length > 600) a[k] = a[k].slice(0, 600) + '…'; return { function: { name: c.function.name, arguments: a } }; });
    if (m.role === 'tool') out.tool_name = names.get(m.tool_call_id) || 'tool';
    return out;
  });
}

// ---- one request to Ollama ----
async function request(ctx, body, onText, code) {
  let res;
  try { res = await fetch(ctx.root + '/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: ctx.model, stream: true, keep_alive: '30m', ...body, options: { ...OPTIONS, ...body.options } }), signal: ctx.signal }); }
  catch (e) { if (e.name === 'AbortError') throw e; const le = new Error(ctx.offline); le.status = 0; throw le; }
  if (!res.ok) {
    const t = (await res.text().catch(() => '')).slice(0, 300);
    const e = new Error(res.status === 404 && /not found/i.test(t) ? `Model "${ctx.model}" is not installed in Ollama. Run "ollama run ${ctx.model}" (or pick another local model).` : `Local server: HTTP ${res.status} ${t}`); e.status = res.status; throw e;
  }
  const out = { text: '', raw: [], finish: 'stop', usage: null };
  let sent = 0; let looped = false;
  const flush = (upto) => { if (onText && upto > sent) { onText(out.text.slice(sent, upto)); sent = upto; } };
  const take = (j) => {
    if (j.error) throw new Error('Local server: ' + j.error);
    const m = j.message || {};
    if (m.thinking && ctx.onThinking) ctx.onThinking(m.thinking);
    if (m.content && !looped) {
      out.text += m.content;
      const cut = repeatCut(out.text, code);
      if (cut >= 0) { looped = true; out.text = out.text.slice(0, cut).replace(/\s+$/, ''); out.finish = 'stop'; } else flush(safeLength(out.text));
    }
    for (const c of m.tool_calls || []) out.raw.push(c.function || c);
    if (j.done_reason && !looped) out.finish = j.done_reason;
    if (j.prompt_eval_count != null || j.eval_count != null) out.usage = { in: j.prompt_eval_count || 0, out: j.eval_count || 0 };
  };
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  try {
    for (; !looped;) { // leaving early cancels the stream, which stops the model
      const { done, value } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true }); let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); const j = line && parseJson(line); if (j) take(j); }
    }
    const j = buf.trim() && parseJson(buf.trim()); if (j) take(j);
  } finally { reader.cancel().catch(() => {}); }
  if (!looped) { const cut = repeatCut(out.text + '\n', code); if (cut >= 0) out.text = out.text.slice(0, cut).replace(/\s+$/, ''); }
  flush(out.text.length);
  return out;
}

const done = (out, calls, text) => ({ text: text === undefined ? out.text : text, toolCalls: calls.map((c, n) => ({ id: 'call_' + Date.now().toString(36) + n, name: c.name, args: JSON.stringify(c.args) })), finish: calls.length ? 'tool_calls' : out.finish, usage: out.usage });

// ---- what kind of request is this? ----
const MAKE = /\b(write|create|make|build|generate|save|develop|code|draft|prepare|produce)\b/i;
const COMPUTER = /\b(run|execute|open|launch|kill|list|ls|install|uninstall|delete|remove|move|copy|rename|mkdir|download|git|npm|pip|brew|curl|ping|terminal|command|folder|directory|files?|disk|storage|memory|ram|cpu|battery|process(es)?|port|search|look up|google)\b/i;
const CODE_NOUN = /\b(full file|complete file|whole file|app|application|web ?page|website|site|game|tool|tracker|calculator|script|program|landing page|dashboard|component|function|class)\b|\.(py|js|mjs|ts|html?|css|json|sh|c|cpp|java|go|rs|rb|php|swift|kt|sql)\b/i;
const SLIDES = /\b(pptx?|powerpoint|slides?|slide ?deck|presentation|deck)\b/i;
const MAKEABLE = /\b(pdfs?|pptx?|powerpoint|slides?|presentations?|decks?|documents?|docx?|word docs?|reports?|essays?|files?|code|programs?|scripts?|apps?)\b/i;
const CAN_YOU = /^\s*(can|could|will|would) you\b|^\s*are you (able|capable)\b|^\s*do you (know how|support)\b|^\s*is it possible\b/i;
const HAS_TOPIC = /\b(about|on|of|for|called|named|titled|that|which|with|summary)\b/i;
const QUESTION = /^\s*(what|why|how|who|when|explain|tell me about|define|is|are|does|do|can you explain)\b/i;
function intent(text, tools) {
  const has = (n) => fnsOf(tools).some((f) => f.name === n); const u = String(text || '');
  if (u.startsWith('[CAELIX')) return 'chat';
  const mine = /\b(my|this) (computer|mac|laptop|machine|folder|directory|desktop|downloads|documents|disk)\b|\b(disk|storage) space\b|\bfree (space|memory)\b|\bwhich folder\b/i.test(u);
  if (CAN_YOU.test(u) && MAKE.test(u) && MAKEABLE.test(u) && !HAS_TOPIC.test(u.replace(/^\s*(can|could|will|would) you\b/i, ''))) return 'capability'; // "can you write pdfs" is a question about me, not a request for a PDF about "pdfs"
  if (QUESTION.test(u) && !mine && !MAKE.test(u)) return 'chat';
  if (has('WriteDocument') && MAKE.test(u) && (/\b(pdf|document|report|essay|docx?)\b/i.test(u) || SLIDES.test(u)) && !/\.(py|js|ts|sh)\b/i.test(u)) return 'document';
  if (has('Write') && MAKE.test(u) && CODE_NOUN.test(u)) return 'code';
  if (ACTION_TOOLS.some(has) && (COMPUTER.test(u) || mine)) return 'action';
  return 'chat';
}

// ---- documents: one generation per page, then ONE WriteDocument call holding all of them ----
const WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
function pageCount(u) { const m = /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)[ -]?(?:pages?|slides?)\b/i.exec(u); return Math.min(10, Math.max(1, m ? (Number(m[1]) || WORDS[m[1].toLowerCase()]) : SLIDES.test(u) ? 5 : 1)); }
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
function docName(u) {
  const named = /\b(?:called|named|titled)\s+["']?([\w -]{1,40}?)["']?(?=\s+(?:about|on|with|that|for|which)\b|[.,!?]|$)/i.exec(u); if (named) return slug(named[1]);
  const about = /\b(?:about|on|of)\s+(?:the\s+)?([\w -]{2,40}?)(?=[.,!?]|\s+(?:with|that|and|in)\b|$)/i.exec(u); return slug(about ? about[1] : '') || 'document';
}
const stripFence = (s) => String(s || '').trim().replace(/^```[\w-]*\n/, '').replace(/\n```\s*$/, '').trim();
// the document's own title, when the user gave one: titled "Beginner's Guide to Python"
function docTitle(u) {
  const m = /\b(?:titled|called|named)\s+(?:["“](.+?)["”]|'(.+?)'(?=[\s.,!?]|$))/i.exec(u); if (m) return (m[1] || m[2]).trim();
  const w = /\b(?:titled|called|named)\s+([\w -]{1,40}?)(?=\s+(?:about|on|with|that|for|which)\b|[.,!?]|$)/i.exec(u); return w ? w[1].trim() : '';
}
// Phase 1: exactly n page topics as strict JSON. A small model asked for a whole document in one go restarts it; asked for a list it does not.
async function outline(ctx, u, n, slides) {
  const sys = `You plan a ${slides ? 'slide deck' : 'document'}. Reply with JSON: {"pages": [...]} holding exactly ${n} short, different ${slides ? 'slide' : 'page'} titles in reading order. Do not include a table of contents or the document title.`;
  const schema = { type: 'object', properties: { pages: { type: 'array', items: { type: 'string' }, minItems: n, maxItems: n } }, required: ['pages'] };
  let ask = `Request: ${u}`; let got = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await request(ctx, { messages: [{ role: 'system', content: sys }, { role: 'user', content: ask }], format: schema, options: { ...STRICT, num_predict: 250 } }, null, true);
    const v = parseJson(stripFence(r.text)); got = v && Array.isArray(v.pages) ? v.pages.map((x) => String(x).replace(/^[\d.)\s:-]+/, '').trim()).filter(Boolean) : [];
    if (got.length === n && new Set(got.map((x) => x.toLowerCase())).size === n) return got;
    ask = `Request: ${u}\nSend exactly ${n} different titles.`;
  }
  const seen = new Set(); got = got.filter((x) => !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase())).slice(0, n); // fewer than asked: fill in so the page count is still exact
  while (got.length < n) got.push((slides ? 'Slide ' : 'Part ') + (got.length + 1));
  return got;
}
// the model writes only the body; CAELIX owns every heading, so no page can repeat the title or a contents list
function cleanPage(text, title) {
  const same = (l) => title && l.replace(/^#+\s*|[*_]/g, '').trim().toLowerCase() === title.toLowerCase();
  let raw = String(text).trim().replace(/^```(?:markdown|md)?[ \t]*\n/, ''); if (/^```(?:markdown|md)?[ \t]*\n/i.test(String(text).trim())) raw = raw.replace(/\n```\s*$/, ''); // a whole reply wrapped in a fence
  const kept = []; let skip = false;
  for (const l of raw.split('\n')) { // a contents list, wherever it sits
    if (/^\s*(#+\s*|\*\*)?\s*(table of )?contents\b/i.test(l)) { skip = true; continue; }
    if (skip && (/^\s*([-*]|\d+[.)])\s/.test(l) || !l.trim())) continue;
    skip = false; kept.push(l);
  }
  while (kept.length && (!kept[0].trim() || /^#+\s/.test(kept[0]) || same(kept[0]))) kept.shift(); // a heading the model added at the top
  let fenced = false; // the page already has its heading; any the model adds become sub-headings (but a # inside code is a comment)
  return kept.filter((l) => !same(l)).map((l) => { if (/^\s*(```|~~~)/.test(l)) fenced = !fenced; return !fenced && /^#{1,6}[ \t]+/.test(l) ? l.replace(/^#{1,6}[ \t]+/, '### ') : l; }).join('\n').trim();
}
// a page that hit the length cap ends mid-sentence: keep everything up to its last complete line
function endCleanly(text) {
  const lines = String(text).split('\n'); let fenced = false; for (const l of lines) if (/^\s*(```|~~~)/.test(l)) fenced = !fenced;
  if (fenced) { lines.pop(); return lines.join('\n').replace(/\s+$/, '') + '\n```'; } // drop the half-written code line, close the block
  while (lines.length > 1 && !/[.!?:)`]\s*$/.test(lines[lines.length - 1])) lines.pop();
  return lines.join('\n');
}
const PAGE_TOKENS = 280; // about 30 seconds for five pages on an Apple A-series chip; longer pages only add waiting
async function makeDocument(ctx, u) {
  const n = pageCount(u); const slides = SLIDES.test(u); const title = docTitle(u); let usage = null;
  const topics = n > 1 ? await outline(ctx, u, n, slides) : [''];
  const sys = slides ? 'You write the bullet points of ONE slide in Markdown: 3 to 5 short bullets. Write no title, no heading, no introduction, no code fences.'
    : 'You write the body of ONE page of a larger document in Markdown: 90 to 140 words (short paragraphs or bullets, plus one small code example if it helps). Write no document title, no table of contents, no overall introduction or conclusion, and no heading. Put code in fenced blocks at the left margin.';
  const page = async (i) => {
    const ask = `Request: ${u}\n` + (n > 1 ? `You are writing ${slides ? 'slide' : 'page'} ${i + 1} of ${n}: "${topics[i]}". Write only that.` : 'Write the whole thing.');
    const min = slides ? 25 : 80; let r = await request(ctx, { messages: [{ role: 'system', content: sys }, { role: 'user', content: ask }], options: { num_predict: PAGE_TOKENS } }, null);
    if (cleanPage(r.text, title).length < min) r = await request(ctx, { messages: [{ role: 'system', content: sys }, { role: 'user', content: ask + '\nYour last answer was too short. Write the full text now.' }], options: { num_predict: PAGE_TOKENS } }, null);
    usage = r.usage || usage; const body = cleanPage(r.finish === 'length' ? endCleanly(r.text) : r.text, title);
    return (i === 0 && title ? `# ${title}\n\n` : '') + (topics[i] ? `${slides ? '#' : '##'} ${topics[i]}\n\n` : '') + body;
  };
  const pages = []; const todo = [...Array(n).keys()]; // the pages do not depend on each other, so they are written at the same time (Ollama queues what it cannot run together)
  await Promise.all(Array.from({ length: Math.min(3, n) }, async () => { for (let i; (i = todo.shift()) !== undefined;) pages[i] = await page(i); }));
  if (pages.some((p) => p.replace(/^#+.*$/gm, '').trim().length < 20)) return null;
  const format = /\bhtml\b/i.test(u) ? 'html' : /\b(markdown|\.md)\b/i.test(u) ? 'md' : /\btxt\b|text file/i.test(u) ? 'txt' : 'pdf';
  const note = /\b(pptx?|powerpoint)\b/i.test(u) ? `CAELIX cannot write PowerPoint files yet, so I made the ${slides ? 'slides' : 'document'} as a ${format.toUpperCase()}, one ${slides ? 'slide' : 'page'} per page.\n\n` : /\b(docx?|word)\b/i.test(u) ? `CAELIX cannot write Word files yet, so I made it as a ${format.toUpperCase()}.\n\n` : '';
  return done({ usage, finish: 'stop' }, [{ name: 'WriteDocument', args: { filename: slug(title) || docName(u), format, content: pages.join(format === 'pdf' || format === 'html' ? `\n\n${PAGE_BREAK}\n\n` : '\n\n') } }], note);
}

// ---- code: ask for the whole program in one block, then ONE Write call ----
const EXT = { html: 'html', htm: 'html', javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', python: 'py', py: 'py', css: 'css', json: 'json', bash: 'sh', sh: 'sh', shell: 'sh', java: 'java', c: 'c', cpp: 'cpp', go: 'go', rust: 'rs', ruby: 'rb', php: 'php', swift: 'swift', kotlin: 'kt', sql: 'sql' };
const FILE = /((?:~|\/)?[\w./-]*[\w-]+\.(?:py|js|mjs|ts|jsx|tsx|html?|css|json|sh|c|cpp|java|go|rs|rb|php|swift|kt|sql))\b/i;
function codeFile(u, reply) {
  let fences = [...String(reply).matchAll(/```([\w+-]*)[ \t]*\n([\s\S]*?)(?:```|$)/g)].filter((m) => m[2].trim() && !/^(output|text|console)$/i.test(m[1]));
  if (!fences.length) { if (!/^\s*(<!doctype|<html|import |from |def |function |const |let |#!)/i.test(reply)) return null; fences = [['', '', reply]]; }
  const isHtml = (m) => /^html?$/i.test(m[1]) || /<!doctype|<html/i.test(m[2]);
  const named = FILE.exec(u); const wanted = named ? named[1].split('.').pop().toLowerCase() : '';
  let big = (wanted && fences.find((m) => EXT[m[1].toLowerCase()] === wanted)) || fences.find(isHtml) || fences.slice().sort((a, b) => b[2].length - a[2].length)[0];
  let body = big[2]; let ext = EXT[String(big[1]).toLowerCase()] || '';
  if (isHtml(big)) { // a page split into html / css / js blocks becomes one page
    ext = 'html';
    const pick = (re) => fences.filter((m) => m !== big && re.test(m[1])).map((m) => m[2].trim()).join('\n');
    const css = pick(/^css$/i); const js = pick(/^(js|javascript)$/i);
    if (css) { body = body.replace(/<link[^>]*rel=["']stylesheet["'][^>]*href=["'](?!https?:)[^"']+["'][^>]*>\s*/gi, ''); if (!/<style/i.test(body)) body = /<\/head>/i.test(body) ? body.replace(/<\/head>/i, () => `<style>\n${css}\n</style>\n</head>`) : `<style>\n${css}\n</style>\n${body}`; }
    if (js) { body = body.replace(/<script[^>]*src=["'](?!https?:)[^"']+["'][^>]*>\s*<\/script>\s*/gi, ''); if (!/<script/i.test(body)) body = /<\/body>/i.test(body) ? body.replace(/<\/body>/i, () => `<script>\n${js}\n</script>\n</body>`) : `${body}\n<script>\n${js}\n</script>`; }
  }
  const kind = /\b(todo|to-do|calculator|game|tracker|timer|clock|notes?|weather|quiz|snake|portfolio|landing|dashboard)\b/i.exec(u);
  const file_path = named ? named[1] : (kind ? kind[1].toLowerCase().replace('to-do', 'todo') : (ext === 'html' ? 'index' : 'main')) + '.' + (ext || 'txt');
  return { name: 'Write', args: { file_path, content: body.replace(/\s+$/, '') + '\n' } };
}
async function makeCode(ctx, u, tools) {
  const sys = 'Reply with the complete, working code for the request inside ONE fenced code block with a language tag. For a web page make ONE html file with the css in <style> and the javascript in <script>. No explanation.';
  let ask = u;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await request(ctx, { messages: [{ role: 'system', content: sys }, { role: 'user', content: ask }] }, null, true);
    const call = codeFile(u, r.text);
    if (call && !validate(call, tools)) return done(r, [call], '');
    ask = u + '\nYour last answer had no usable code block. Send only the code, in one fenced block.';
  }
  return null;
}

// ---- computer actions: the reply is forced into a JSON schema, checked, and corrected once ----
function actionSchema(fns) {
  const variant = (name, params) => ({ type: 'object', properties: { tool: { type: 'string', enum: [name] }, arguments: { type: 'object', properties: Object.fromEntries(Object.entries(params.properties || {}).filter(([k]) => (params.required || []).includes(k)).map(([k, v]) => [k, { type: v.type || 'string' }])), required: params.required || [] } }, required: ['tool', 'arguments'] });
  const all = fns.map((f) => variant(f.name, f.parameters || {})); return all.length === 1 ? all[0] : { anyOf: all }; // no "just answer" option: the request was already judged to need a tool, and small models take that way out every time
}
// worked examples as real earlier turns: a small model copies these far better than examples inside a prompt
function actionMessages(fns, u, cwd) {
  const home = os.homedir(); const has = (n) => fns.some((f) => f.name === n);
  const shots = [];
  const shot = (ask, tool, args) => shots.push({ role: 'user', content: ask }, { role: 'assistant', content: JSON.stringify({ tool, arguments: args }) });
  if (has('Bash')) {
    shot('which folder am I in', 'Bash', { command: 'pwd' });
    shot('list the files in my Documents folder', 'Bash', { command: `ls -la ${home}/Documents` });
    shot('make a folder called photos on my desktop', 'Bash', { command: `mkdir -p ${home}/Desktop/photos` });
    shot('how much disk space is free', 'Bash', { command: 'df -h /' });
    shot('install express with npm', 'Bash', { command: 'npm install express' });
  }
  if (has('WebSearch')) shot('search the web for the weather in Paris', 'WebSearch', { query: 'weather in Paris' });
  return [{ role: 'system', content: `You turn each request into one JSON tool call for the user's ${process.platform === 'darwin' ? 'Mac' : 'computer'}. Home folder: ${home}. Downloads, Desktop and Documents are inside it. Tools: ${fns.map((f) => `${f.name}(${((f.parameters && f.parameters.required) || []).join(', ')})`).join(', ')}.` }, ...shots, { role: 'user', content: u }];
}
async function makeAction(ctx, u, tools, cwd) {
  let fns = fnsOf(tools).filter((f) => ACTION_TOOLS.includes(f.name));
  const online = /\b(search the web|web search|google|online|internet|news|price|latest)\b/i.test(u);
  if (fns.some((f) => f.name === 'Bash')) fns = fns.filter((f) => f.name === 'Bash' || (online && f.name === (/https?:\/\//.test(u) ? 'WebFetch' : 'WebSearch'))); // on this computer one tool is enough: the shell; the web tools only when the web is asked for
  if (online && !/https?:\/\//.test(u) && fns.some((f) => f.name === 'WebSearch')) fns = fns.filter((f) => f.name === 'WebSearch'); // asked for the web: search it
  if (!fns.length) return null;
  const messages = actionMessages(fns, u, cwd);
  const format = actionSchema(fns);
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await request(ctx, { messages, format, options: STRICT }, null, true);
    const v = parseJson(stripFence(r.text));
    const call = v && { name: v.tool, args: v.arguments };
    const problem = !v ? 'it was not valid JSON' : validate(call, tools);
    if (!problem) return done(r, [call], '');
    messages.push({ role: 'assistant', content: r.text.slice(0, 600) }, { role: 'user', content: `That tool call was rejected: ${problem}. Send the corrected JSON only.` });
  }
  return done({ usage: null, finish: 'stop' }, [], 'I could not produce a valid tool call for that. Try saying it more specifically, for example the exact command or file name.');
}

// ---- larger local models that handle tool calls themselves: same settings, same checks ----
async function nativeTools(ctx, history, tools, onText) {
  const slim = fnsOf(tools).filter((f) => CORE.includes(f.name)).map((f) => ({ type: 'function', function: { name: f.name, description: String(f.description || '').split('. ')[0].slice(0, 120), parameters: f.parameters } }));
  const messages = toOllama(history);
  for (let attempt = 0; ; attempt++) {
    const r = await request(ctx, { messages, tools: slim, options: STRICT }, onText, true);
    let calls = r.raw.map((c) => ({ name: c.name, args: typeof c.arguments === 'string' ? parseJson(c.arguments) : c.arguments }));
    let broken = '';
    if (!calls.length) { // a tool call typed out as text
      const m = /^\s*(?:```(?:json)?\s*|<tool_call>\s*)?(\{[\s\S]*"(?:name|arguments)"[\s\S]*\})\s*(?:```|<\/tool_call>)?\s*$/.exec(r.text);
      if (m) { const v = parseJson(m[1]); if (v && v.name) { calls = [{ name: v.name, args: v.arguments }]; r.text = ''; } else broken = 'the JSON was malformed'; }
    }
    const problem = broken || calls.map((c) => validate(c, tools)).find(Boolean) || '';
    if (!problem) return done(r, calls);
    if (attempt >= 1) return done(r, calls.filter((c) => !validate(c, tools)), r.text || `The model's tool call was invalid twice (${problem}).`);
    messages.push({ role: 'assistant', content: (r.text || JSON.stringify(r.raw)).slice(0, 600) }, { role: 'user', content: `That tool call was rejected: ${problem}. Call the tool again with valid JSON arguments.` });
  }
}

const sizes = new Map();
async function isSmall(ctx) { // small or tool-less models get the guided path
  if (sizes.has(ctx.model)) return sizes.get(ctx.model);
  try {
    const r = await fetch(ctx.root + '/api/show', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: ctx.model }), signal: AbortSignal.timeout(2500) });
    const j = await r.json(); const m = /([\d.]+)\s*([BM])/i.exec((j.details && j.details.parameter_size) || ''); const billions = m ? Number(m[1]) / (m[2].toUpperCase() === 'M' ? 1000 : 1) : 0;
    const small = (Array.isArray(j.capabilities) && !j.capabilities.includes('tools')) || (billions > 0 && billions <= 2) || /^arka(:|$)/.test(ctx.model);
    sizes.set(ctx.model, small); return small;
  } catch (_) { return true; }
}

// ---- up to three steps for one request, planned from the user's words (a small model cannot be trusted to plan) ----
const ANY_FILE = /((?:~|\/)?[\w./-]*[\w-]+\.(?:py|js|mjs|ts|jsx|tsx|html?|css|json|sh|c|cpp|h|java|go|rs|rb|php|swift|kt|sql|md|txt|csv|ya?ml|toml|ini))\b/i;
const EDIT = /\b(fix|edit|change|update|modify|correct|refactor|replace|improve|debug)\b|\badd\b[\s\S]*\b(to|in|into)\b|\bremove\b[\s\S]*\bfrom\b/i;
const READ = /\b(read|open|show|cat|view|look at|check|summari[sz]e|explain)\b/i;
const RUN = /\b(run|execute|test|launch|open)\s+(it|that|this|the (file|script|program|page))\b/i;
const SPLIT = /\s*(?:,?\s*\b(?:and then|then|after that|afterwards)\b|;)\s*/i;
function fileIn(text) {
  const m = ANY_FILE.exec(String(text || '')); if (!m) return '';
  let f = m[1]; if (f.startsWith('~')) return os.homedir() + f.slice(1);
  const dir = /\b(?:on|in|from) (?:my |the )?(desktop|downloads|documents)\b/i.exec(text);
  return dir && !f.includes('/') ? `${os.homedir()}/${dir[1][0].toUpperCase()}${dir[1].slice(1).toLowerCase()}/${f}` : f;
}
function plan(u, tools, earlier) {
  const has = (n) => fnsOf(tools).some((f) => f.name === n);
  const clauses = String(u).split(SPLIT).map((c) => c.trim()).filter(Boolean);
  let file = fileIn(u); if (!file && /\b(this|that|the|same) (file|script)\b/i.test(u)) file = fileIn(earlier);
  const steps = [];
  if (file && has('Read') && has('Write') && EDIT.test(u) && !/\b(delete|remove|rename|move|copy) (the )?file\b/i.test(u)) {
    steps.push({ kind: 'read', file }, { kind: 'edit', file, text: u });
    const at = clauses.findIndex((c) => EDIT.test(c));
    for (const c of clauses.slice(at + 1)) { if (RUN.test(c)) steps.push({ kind: 'run', file }); else if (intent(c, tools) === 'action') steps.push({ kind: 'action', text: c }); }
    return steps.slice(0, MAX_STEPS);
  }
  for (const c of clauses) {
    const f = fileIn(c) || file;
    if (RUN.test(c) && has('Bash')) steps.push({ kind: 'run', file: f });
    else if (f && has('Read') && READ.test(c) && !MAKE.test(c)) steps.push({ kind: 'read', file: f });
    else { const kind = intent(c, tools); if (kind !== 'chat' && kind !== 'capability') steps.push({ kind, text: c }); }
  }
  return steps.slice(0, MAX_STEPS);
}
const unnumber = (out) => String(out).split('\n').map((l) => l.replace(/^ *\d+\t/, '')).join('\n');
async function makeEdit(ctx, step, shown, tools) {
  if (/\[PARTIAL view|…$/m.test(shown) || unnumber(shown).length > MAX_REWRITE) return { text: `I read ${step.file}, but it is too large for the local model to rewrite safely, so I did not change it. Use a larger model for this file.` };
  const before = shown === '(empty file)' ? '' : unnumber(shown);
  const sys = 'You edit a file. Make only the change the user asks for and keep everything else exactly as it is. Reply with the complete new file inside ONE fenced code block. No explanation.';
  let ask = `Task: ${step.text}\nFile ${step.file}:\n\`\`\`\n${before}\n\`\`\``;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await request(ctx, { messages: [{ role: 'system', content: sys }, { role: 'user', content: ask }], options: STRICT }, null, true);
    const m = /```[\w+-]*[ \t]*\n([\s\S]*?)```/.exec(r.text);
    const next = m ? m[1].replace(/\s+$/, '') + (before.endsWith('\n') ? '\n' : '') : '';
    const shrunk = next.length < before.length * 0.6 && !/\b(remove|delete|shorten|simplify)\b/i.test(step.text);
    const problem = !next.trim() ? 'there was no complete file in a code block' : next.trim() === before.trim() ? 'nothing was changed' : shrunk ? 'parts of the file are missing' : '';
    if (!problem) { const call = { name: 'Write', args: { file_path: step.file, content: next } }; if (!validate(call, tools)) return done(r, [call], ''); }
    ask += `\n\nYour last answer was rejected: ${problem}. Send the whole corrected file.`;
  }
  return { text: `I read ${step.file} but could not produce a safe edit, so the file is unchanged.` };
}
function runCall(file) {
  const q = `'${String(file).replace(/'/g, `'\\''`)}'`; const ext = String(file).split('.').pop().toLowerCase();
  const command = ext === 'py' ? `python3 ${q}` : /^m?js$/.test(ext) ? `node ${q}` : ext === 'sh' ? `sh ${q}` : /^html?$/.test(ext) ? `open ${q}` : '';
  return command ? { name: 'Bash', args: { command } } : null;
}
// the tool calls already made for this request, with their results
function stepsDone(messages, from) {
  const out = []; const byId = new Map();
  for (const m of messages.slice(from + 1)) {
    for (const c of m.tool_calls || []) { const e = { name: c.function.name, args: parseJson(c.function.arguments) || {}, result: '' }; byId.set(c.id, e); out.push(e); }
    if (m.role === 'tool' && byId.has(m.tool_call_id)) byId.get(m.tool_call_id).result = textOf(m.content);
  }
  return out;
}
const failed = (r) => /^(Error|Exit code|Permission|Blocked|The user denied|Cancelled)/.test(r);

// What was done, written from the real results: a small model's own summary claimed steps that never ran
function factReport(made) {
  const clip = (t) => '```\n' + (String(t).length > 1500 ? String(t).slice(0, 1500) + '\n…' : String(t)) + '\n```';
  return made.map((d) => {
    const first = d.result.split('\n')[0];
    if (failed(d.result)) return `The ${d.name} step failed:\n${clip(d.result)}`;
    if (d.name === 'Bash') return `Ran \`${d.args.command}\`:\n${clip(d.result || '(no output)')}`;
    if (d.name === 'Read') return made.length > 1 ? `Read ${d.args.file_path}.` : `${d.args.file_path}:\n${clip(unnumber(d.result))}`;
    return first + (/[.!?)]$/.test(first) ? '' : '.');
  }).join('\n\n');
}

// "can you write pdfs?": answered by CAELIX itself, since a 1.5B model denies what the app can do
function capability(u) {
  const e = /\b(pptx?|powerpoint)\b/i.test(u) ? 'PowerPoint files are not supported yet, but I can make the slides as a PDF (one slide per page) or an HTML page. ' : /\b(docx?|word)\b/i.test(u) ? 'Word files are not supported yet, but I can make the document as a PDF, HTML or Markdown file. ' : '';
  const what = SLIDES.test(u) ? 'Yes. ' + e + 'Tell me the topic, for example: "make a 5 slide presentation about Python".' : /\b(code|program|script|app|files?)\b/i.test(u) && !/\b(pdf|document|report)\b/i.test(u) ? 'Yes, I can write complete code files and whole projects on your computer. Tell me what to build, for example: "build a to-do app".' : 'Yes. ' + e + 'I can create PDFs, HTML, Markdown and text documents, and they are saved in your CAELIX Chats folder. Tell me the topic, for example: "make a 3-page PDF about Python basics".';
  return what;
}
const forget = (model) => { sizes.delete(model); }; // re-read after the model is updated

// Same shape of result as the cloud providers: { text, toolCalls, finish, usage }
async function chat({ root, model, messages, tools, signal, onText, onThinking, offline }) {
  if (model === 'sol') model = 'arka'; // the model was renamed; a saved choice of the old name still works
  const ctx = { root, model, signal, onThinking, offline };
  const history = trim(messages);
  const small = await isSmall(ctx);
  const plain = async (msgs) => ({ ...done(await request(ctx, { messages: toOllama(msgs) }, onText || (() => {})), []), finish: 'stop' }); // hitting the length cap is the end of the answer, never a reason to continue
  if (!tools || !tools.length) return plain(history);
  if (!small) return nativeTools(ctx, history, tools, onText || (() => {}));
  const sys = history[0] && history[0].role === 'system' ? textOf(history[0].content) : '';
  const memory = sys.indexOf('\nSaved memories');
  const talk = () => plain([{ role: 'system', content: ARKA_SYSTEM + (memory >= 0 ? sys.slice(memory) : '') }, ...history.filter((m) => m.role !== 'tool' && m.role !== 'system' && !m.tool_calls)]);
  const real = (m) => m.role === 'user' && !textOf(m.content).startsWith('[CAELIX');
  let at = messages.length - 1; while (at >= 0 && !real(messages[at])) at--;
  const last = messages[messages.length - 1];
  if (at < 0 || (last.role === 'user' && !real(last))) return talk();
  const u = textOf(messages[at].content).split('\n\n[CAELIX note')[0];
  const made = stepsDone(messages, at);
  const earlier = messages.slice(0, at).filter((m) => m.role !== 'system').reverse().map((m) => textOf(m.content) + ' ' + JSON.stringify(m.tool_calls || '')).join(' ');
  if (!made.length && intent(u, tools) === 'capability') { const text = capability(u); if (onText) onText(text); return done({ usage: null, finish: 'stop' }, [], text); }
  const steps = plan(u, tools, earlier);
  const summarise = () => plain([{ role: 'system', content: 'You report what was done. Answer in one to four short sentences using only the results shown. If something failed, say so. Do not write code or JSON.' }, { role: 'user', content: `The user asked: ${u.slice(0, 600)}\n` + made.map((d, n) => `Step ${n + 1}, ${d.name} ${String(d.args.file_path || d.args.command || d.args.query || d.args.filename || '').slice(0, 200)}\nResult: ${d.result.slice(0, made.length > 1 ? 600 : 2500)}`).join('\n') }]);
  // the model only words the answer when there is something to digest (web results, or "summarise / explain this file")
  const report = () => {
    const tail = made[made.length - 1];
    if (!failed(tail.result) && (/^Web/.test(tail.name) || (tail.name === 'Read' && /\b(summari[sz]e|explain|what|why|how|tell me)\b/i.test(u)))) return summarise();
    const text = factReport(made); if (onText) onText(text); return done({ usage: null, finish: 'stop' }, [], text);
  };
  if (made.length && (made.length >= Math.min(steps.length, MAX_STEPS) || failed(made[made.length - 1].result))) return report();
  const step = steps[made.length];
  if (!step) return made.length ? report() : talk();
  const prev = made[made.length - 1];
  const cwd = (/^Working directory: (.*)$/m.exec(textOf(messages[0] && messages[0].content)) || [])[1];
  const words = step.text && prev && /\b(it|that|those|them|result)\b/i.test(step.text) ? `${step.text}\nResult of the previous step: ${prev.result.slice(0, 400)}` : step.text;
  let result = null;
  if (step.kind === 'read') result = done({ usage: null, finish: 'stop' }, [{ name: 'Read', args: { file_path: step.file } }], '');
  else if (step.kind === 'edit') result = await makeEdit(ctx, step, prev ? prev.result : '', tools);
  else if (step.kind === 'run') { const written = [...made].reverse().find((d) => d.args.file_path); const call = runCall(step.file || (written && written.args.file_path) || ''); result = call ? done({ usage: null, finish: 'stop' }, [call], '') : null; }
  else if (step.kind === 'document') result = await makeDocument(ctx, words);
  else if (step.kind === 'code') result = await makeCode(ctx, words, tools);
  else if (step.kind === 'action') result = await makeAction(ctx, words, tools, cwd);
  if (!result) return made.length ? report() : talk();
  if (!result.toolCalls) result = done({ usage: null, finish: 'stop' }, [], result.text); // a step that explains why it did nothing
  if (result.text && onText) onText(result.text);
  return result;
}

module.exports = { cleanPage, endCleanly, ARKA_SYSTEM, forget, chat, repeatCut, plan, validate, intent, codeFile, pageCount, trim, OPTIONS, PAGE_BREAK };
