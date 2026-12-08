'use strict';
// The Local provider's own agent layer. Small local models are unreliable at deciding and formatting tool calls,
// so CAELIX decides what kind of request it is, asks the model only for the part it is good at, and checks the result.
// Talks to Ollama's native /api/chat, because its OpenAI-style endpoint ignores num_ctx and the repeat settings.
const os = require('os');

const OPTIONS = Object.freeze({ temperature: 0.25, repeat_penalty: 1.28, repeat_last_n: 128, num_ctx: 4096, num_predict: 2048 });
const PAGE_BREAK = '<!-- pagebreak -->';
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
async function request(ctx, body, onText) {
  let res;
  try { res = await fetch(ctx.root + '/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: ctx.model, stream: !!onText, ...body, options: { ...OPTIONS, ...body.options } }), signal: ctx.signal }); }
  catch (e) { if (e.name === 'AbortError') throw e; const le = new Error(ctx.offline); le.status = 0; throw le; }
  if (!res.ok) {
    const t = (await res.text().catch(() => '')).slice(0, 300);
    const e = new Error(res.status === 404 && /not found/i.test(t) ? `Model "${ctx.model}" is not installed in Ollama. Run "ollama run ${ctx.model}" (or pick another local model).` : `Local server: HTTP ${res.status} ${t}`); e.status = res.status; throw e;
  }
  const out = { text: '', raw: [], finish: 'stop', usage: null };
  const take = (j) => {
    if (j.error) throw new Error('Local server: ' + j.error);
    const m = j.message || {};
    if (m.thinking && ctx.onThinking) ctx.onThinking(m.thinking);
    if (m.content) { out.text += m.content; if (onText) onText(m.content); }
    for (const c of m.tool_calls || []) out.raw.push(c.function || c);
    if (j.done_reason) out.finish = j.done_reason;
    if (j.prompt_eval_count != null || j.eval_count != null) out.usage = { in: j.prompt_eval_count || 0, out: j.eval_count || 0 };
  };
  if (!onText) { take(await res.json()); return out; }
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true }); let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); const j = line && parseJson(line); if (j) take(j); }
    }
    const j = buf.trim() && parseJson(buf.trim()); if (j) take(j);
  } finally { reader.cancel().catch(() => {}); }
  return out;
}

const done = (out, calls, text) => ({ text: text === undefined ? out.text : text, toolCalls: calls.map((c, n) => ({ id: 'call_' + Date.now().toString(36) + n, name: c.name, args: JSON.stringify(c.args) })), finish: calls.length ? 'tool_calls' : out.finish, usage: out.usage });

// ---- what kind of request is this? ----
const MAKE = /\b(write|create|make|build|generate|save|develop|code|draft|prepare|produce)\b/i;
const COMPUTER = /\b(run|execute|open|launch|kill|list|ls|install|uninstall|delete|remove|move|copy|rename|mkdir|download|git|npm|pip|brew|curl|ping|terminal|command|folder|directory|files?|disk|storage|memory|ram|cpu|battery|process(es)?|port|search|look up|google)\b/i;
const CODE_NOUN = /\b(app|application|web ?page|website|site|game|tool|tracker|calculator|script|program|landing page|dashboard|component|function|class)\b|\.(py|js|mjs|ts|html?|css|json|sh|c|cpp|java|go|rs|rb|php|swift|kt|sql)\b/i;
const QUESTION = /^\s*(what|why|how|who|when|explain|tell me about|define|is|are|does|do|can you explain)\b/i;
function intent(text, tools) {
  const has = (n) => fnsOf(tools).some((f) => f.name === n); const u = String(text || '');
  if (u.startsWith('[CAELIX')) return 'chat';
  const mine = /\b(my|this) (computer|mac|laptop|machine|folder|directory|desktop|downloads|documents|disk)\b|\b(disk|storage) space\b|\bfree (space|memory)\b|\bwhich folder\b/i.test(u);
  if (QUESTION.test(u) && !mine && !MAKE.test(u)) return 'chat';
  if (has('WriteDocument') && MAKE.test(u) && /\b(pdf|document|report|essay|docx?)\b/i.test(u) && !/\.(py|js|ts|sh)\b/i.test(u)) return 'document';
  if (has('Write') && MAKE.test(u) && CODE_NOUN.test(u)) return 'code';
  if (ACTION_TOOLS.some(has) && (COMPUTER.test(u) || mine)) return 'action';
  return 'chat';
}

// ---- documents: one generation per page, then ONE WriteDocument call holding all of them ----
const WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
function pageCount(u) { const m = /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)[ -]?pages?\b/i.exec(u); return Math.min(10, Math.max(1, m ? (Number(m[1]) || WORDS[m[1].toLowerCase()]) : 1)); }
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
function docName(u) {
  const named = /\b(?:called|named|titled)\s+["']?([\w -]{1,40}?)["']?(?=\s+(?:about|on|with|that|for|which)\b|[.,!?]|$)/i.exec(u); if (named) return slug(named[1]);
  const about = /\b(?:about|on)\s+(?:the\s+)?([\w -]{2,40}?)(?=[.,!?]|\s+(?:with|that|and|in)\b|$)/i.exec(u); return slug(about ? about[1] : '') || 'document';
}
const stripFence = (s) => String(s || '').trim().replace(/^```[\w-]*\n/, '').replace(/\n```\s*$/, '').trim();
async function makeDocument(ctx, u) {
  const n = pageCount(u); const pages = []; const heads = []; let usage = null;
  for (let i = 1; i <= n; i++) {
    const sys = 'You write one page of a document in Markdown. Output only the page text: a heading, then several full paragraphs (about 300 words). No code fences, no comments about what you are doing.';
    const ask = `Request: ${u}\n` + (n > 1 ? `Write page ${i} of ${n}.` + (heads.length ? ` Earlier pages covered: ${heads.join('; ')}. Cover something different.` : ' Start with the introduction.') : 'Write the whole document.');
    let r = await request(ctx, { messages: [{ role: 'system', content: sys }, { role: 'user', content: ask }] });
    if (stripFence(r.text).length < 80) r = await request(ctx, { messages: [{ role: 'system', content: sys }, { role: 'user', content: ask + '\nYour last answer was too short. Write the full page now.' }] });
    const page = stripFence(r.text); if (page) { pages.push(page); heads.push((page.split('\n').find((l) => l.trim()) || '').replace(/^#+\s*/, '').slice(0, 60)); }
    usage = r.usage || usage;
  }
  if (!pages.length) return null;
  const format = /\bhtml\b/i.test(u) ? 'html' : /\b(markdown|\.md)\b/i.test(u) ? 'md' : /\btxt\b|text file/i.test(u) ? 'txt' : 'pdf';
  return done({ usage, finish: 'stop' }, [{ name: 'WriteDocument', args: { filename: docName(u), format, content: pages.join(format === 'pdf' || format === 'html' ? `\n\n${PAGE_BREAK}\n\n` : '\n\n') } }], '');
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
    const r = await request(ctx, { messages: [{ role: 'system', content: sys }, { role: 'user', content: ask }] });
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
    const r = await request(ctx, { messages, format, options: { repeat_penalty: 1 } }); // a command repeats words on purpose (paths, names); penalising that made the model invent other commands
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
    const r = await request(ctx, { messages, tools: slim }, onText);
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
    const small = (Array.isArray(j.capabilities) && !j.capabilities.includes('tools')) || (billions > 0 && billions <= 2) || /^sol(:|$)/.test(ctx.model);
    sizes.set(ctx.model, small); return small;
  } catch (_) { return true; }
}

// Same shape of result as the cloud providers: { text, toolCalls, finish, usage }
async function chat({ root, model, messages, tools, signal, onText, onThinking, offline }) {
  const ctx = { root, model, signal, onThinking, offline };
  const history = trim(messages);
  const plain = async (msgs) => done(await request(ctx, { messages: toOllama(msgs) }, onText || (() => {})), []);
  if (!tools || !tools.length) return plain(history);
  if (!(await isSmall(ctx))) return nativeTools(ctx, history, tools, onText || (() => {}));
  const last = messages[messages.length - 1];
  const sys = history[0] && history[0].role === 'system' ? history[0] : { role: 'system', content: shortSystem('') };
  if (!last || last.role !== 'user') { // a tool just ran: report it, one atomic call per request
    const results = []; for (let i = messages.length - 1; i >= 0 && messages[i].role === 'tool'; i--) results.unshift(textOf(messages[i].content).slice(0, 2500));
    const asked = [...messages].reverse().find((m) => m.role === 'user');
    return plain([{ role: 'system', content: 'You report what a tool did. Answer the user in one to four short sentences using only the result shown. If it is an error, say so. Do not write code or JSON.' }, { role: 'user', content: `The user asked: ${textOf(asked && asked.content).slice(0, 600)}\nThe real result:\n${results.join('\n')}` }]);
  }
  const u = textOf(last.content).split('\n\n[CAELIX note')[0];
  const cwd = (/^Working directory: (.*)$/m.exec(textOf(messages[0] && messages[0].content)) || [])[1];
  const kind = intent(u, tools);
  const result = kind === 'document' ? await makeDocument(ctx, u) : kind === 'code' ? await makeCode(ctx, u, tools) : kind === 'action' ? await makeAction(ctx, u, tools, cwd) : null;
  if (result) { if (result.text && onText) onText(result.text); return result; }
  const memory = textOf(sys.content).indexOf('\nSaved memories');
  const talk = history.filter((m) => m.role !== 'tool' && m.role !== 'system' && !m.tool_calls);
  return plain([{ role: 'system', content: 'You are Sol, a fast local AI assistant inside CAELIX. Answer the question directly and briefly.' + (memory >= 0 ? textOf(sys.content).slice(memory) : '') }, ...talk]);
}

module.exports = { chat, validate, intent, codeFile, pageCount, trim, OPTIONS, PAGE_BREAK };
