'use strict';
// Tool calling for models that have no native tool support (for example the local my-gemma-hybrid).
// The model is told, in plain words, which tools exist and how to ask for one by writing a small block:
//
//   @@tool WriteDocument
//   filename: report
//   format: pdf
//   content: <<<
//   # Title
//   Body text
//   >>>
//   @@end
//
// This file builds that explanation, turns earlier tool calls/results in the history into the same plain
// form, hides the block from the streamed text, and reads the blocks back into real tool calls.

const MARK = '@@tool';
const END = '@@end';

const oneLine = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); const cut = s.indexOf('. '); if (cut > 20 && cut < n) s = s.slice(0, cut + 1); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function paramList(fn) {
  const props = (fn.parameters && fn.parameters.properties) || {}; const req = new Set((fn.parameters && fn.parameters.required) || []);
  return Object.keys(props).map((k) => {
    const p = props[k] || {}; const t = p.enum ? p.enum.join('|') : (p.type || 'string');
    return `${k}${req.has(k) ? '' : '?'}:${t}`;
  }).join(', ');
}

// What the model is told. Only the tools actually available in this chat are listed.
function systemNote(tools) {
  const fns = (tools || []).map((t) => t.function).filter(Boolean); const has = (n) => fns.some((f) => f.name === n);
  const L = [];
  L.push('TOOLS: you are connected to real tools and can use them. Writing a tool block below really runs the tool on the user\'s computer and the result comes back in the next message. This overrides any earlier rule about not typing tool calls: this block IS how you call a tool.');
  L.push('To call a tool, write a block exactly like this (name after @@tool, then one "name: value" line per argument, then @@end):');
  L.push(`${MARK} ToolName\nargument: value\nbigargument: <<<\nany text, code or markdown over many lines\n>>>\n${END}`);
  L.push('Rules: write the block on its own lines, never inside a code fence. Put long text or code between <<< and >>> exactly as it should be saved, with no escaping. Call one tool at a time, then stop and wait for the result. When the work is done, answer in plain words and do not write a block. Never invent a result; wait for the real one. Use a block ONLY when the request needs one (a file, code to save, a PDF, a command, a web search). For ordinary questions and chat just answer in words.');
  const extra = [];
  if (has('Write')) extra.push('Code / files: Write (file_path, content) creates a file with real code; Edit changes part of a file; Read looks at a file; Bash runs commands.'); else if (has('Bash')) extra.push('Bash (command) runs commands.');
  if (has('WriteDocument')) extra.push('PDF / document (reports, notes, essays - never code): WriteDocument (filename, format: pdf|md|txt|html, content). It saves into the user\'s CAELIX Chats folder.');
  if (has('WebSearch')) extra.push('WebSearch (query) looks things up on the web.');
  if (extra.length) L.push(extra.join('\n'));
  const ex = ['Examples (different tasks, same format):', 'User: How many days are in a leap year?\nYou: A leap year has 366 days.   (a plain question: answer in words, no block)'];
  if (has('Write')) ex.push('User: Write add.js with a function that adds two numbers.\nYou:\n' + renderCall('Write', { file_path: 'add.js', content: 'function add(a, b) {\n  return a + b;\n}\n' }));
  if (has('WriteDocument')) ex.push('User: Make a PDF called volcanoes about how they form.\nYou:\n' + renderCall('WriteDocument', { filename: 'volcanoes', format: 'pdf', content: '# Volcanoes\nA volcano forms where hot rock rises to the surface.\n' }));
  if (has('Bash')) ex.push('User: List the files here.\nYou:\n' + renderCall('Bash', { command: 'ls' }));
  L.push(ex.join('\n\n'));
  L.push('IMPORTANT: when the user asks you to create, write, save or change a file, a program, a script, a page or a PDF, you MUST do it with a tool block (Write / Edit / WriteDocument). Do not paste the code into the chat instead; the file does not exist until a tool block runs. After the result says it was saved, tell the user the path in one short sentence.');
  L.push('You CAN write and run code, create PDFs and documents, edit files and search the web through these tools. When the user asks for any of that, do it with a tool block instead of saying you cannot.');
  const shown = fns.filter((f) => CORE.includes(f.name)); // a small model copes better with a short list of the tools that matter
  L.push('Available tools (argument?:type means optional):\n' + (shown.length ? shown : fns).map((f) => `- ${f.name}(${paramList(f)}): ${oneLine(f.description, 110)}`).join('\n'));
  return L.join('\n\n');
}
const CORE = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WriteDocument', 'WebSearch', 'WebFetch', 'LookAtPage'];

// The full Code-mode prompt is long and its rules ("never type tool calls") confuse a small model, so it gets a short one with the same facts.
function condenseSystem(content) {
  const text = typeof content === 'string' ? content : '';
  if (text.length < 1200) return text;
  const keep = text.split('\n').filter((l) => /^(Working directory:|Platform:|Date:|Permission mode:)/.test(l));
  const mem = text.indexOf('\nSaved memories'); const tail = mem >= 0 ? text.slice(mem, mem + 1500) : '';
  const code = /Code mode/.test(text);
  return ['You are CAELIX, a ' + (code ? 'coding agent that works on the user\'s computer inside their project folder' : 'helpful assistant') + '. Be direct and brief. Read a file before you edit it. Never claim something worked unless a tool result shows it.', ...keep].join('\n') + (tail ? '\n' + tail : '');
}

// One tool call forced out of a small model with a JSON schema, for requests that clearly need an action. Returns the request body to send.
function forceBody(model, userText, tools, cwd) {
  const fns = (tools || []).map((t) => t.function).filter((f) => f && ['Bash', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'].includes(f.name)); // files and PDFs are handled elsewhere
  if (!fns.length) return null;
  const home = require('os').homedir(); const sh = fns.some((f) => f.name === 'Bash');
  const variants = fns.map((f) => ({ type: 'object', properties: { tool: { const: f.name }, arguments: { type: 'object', properties: Object.fromEntries(Object.entries((f.parameters && f.parameters.properties) || {}).map(([k, v]) => [k, { type: v.type || 'string' }])), required: (f.parameters && f.parameters.required) || [] } }, required: ['tool', 'arguments'] }));
  variants.push({ type: 'object', properties: { tool: { const: 'none' } }, required: ['tool'] });
  const sys = 'You turn the user\'s request into exactly ONE tool call for an assistant that controls the user\'s computer (' + process.platform + (cwd ? ', working folder ' + cwd : '') + '). Tools:\n' + fns.map((f) => `- ${f.name}(${paramList(f)}): ${oneLine(f.description, 90)}`).join('\n') + `\nThe user's home folder is ${home} (Downloads is ${home}/Downloads, Desktop is ${home}/Desktop). Use full paths in commands.` + (sh ? `\nAnything about the computer, its files, folders, disk, memory, processes, installing or running software is a Bash command. Examples:\n"list my Downloads" -> {"tool":"Bash","arguments":{"command":"ls -la ${home}/Downloads"}}\n"how much disk space is free" -> {"tool":"Bash","arguments":{"command":"df -h /"}}\n"make a folder called x on my desktop" -> {"tool":"Bash","arguments":{"command":"mkdir -p ${home}/Desktop/x"}}\n"install the npm package lodash" -> {"tool":"Bash","arguments":{"command":"npm install lodash"}}\n"what is running on port 3000" -> {"tool":"Bash","arguments":{"command":"lsof -i :3000"}}\nUse WebSearch only for things on the internet (news, prices, facts), never for the user's own computer.` : '') + '\nIf the request is only a question or chat and needs no tool, answer {"tool":"none"}.';
  return { model, stream: false, temperature: 0, messages: [{ role: 'system', content: sys }, { role: 'user', content: userText }], response_format: { type: 'json_schema', json_schema: { name: 'tool_call', schema: { anyOf: variants } } } };
}
const ACTION = /\b(run|execute|open|launch|start|stop|kill|list|ls|install|uninstall|check|create|make|delete|remove|move|copy|rename|mkdir|search|find|look up|download|git|npm|pip|brew|python|node|curl|ping|show|read|cat|what('s| is) (in|on|running)|how (much|many)|disk|memory|processes|folder|directory|terminal|command|file)\b/i;

function renderCall(name, args) {
  const L = [`${MARK} ${name}`];
  for (const [k, v] of Object.entries(args || {})) {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    if (s.includes('\n') || s.length > 80) L.push(`${k}: <<<\n${s}\n>>>`); else L.push(`${k}: ${s}`);
  }
  L.push(END); return L.join('\n');
}
const safeJson = (s) => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; } };

// history for a model without native tools: calls and results become plain text turns
function convert(messages, tools, plain) {
  const names = new Map(); const out = [];
  for (const m of messages) {
    if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length) {
      for (const c of m.tool_calls) names.set(c.id, c.function.name);
      const txt = (typeof m.content === 'string' ? m.content : '').trim();
      out.push({ role: 'assistant', content: [txt, ...m.tool_calls.map((c) => renderCall(c.function.name, safeJson(c.function.arguments)))].filter(Boolean).join('\n') });
    } else if (m.role === 'tool') {
      const body = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      const prev = out[out.length - 1]; const block = `@@result ${names.get(m.tool_call_id) || 'tool'}\n${body}\n@@end`;
      if (prev && prev.role === 'user' && prev._res) prev.content += '\n' + block; else out.push({ role: 'user', content: block, _res: true });
    } else out.push({ ...m });
  }
  if (plain) return out.map((m) => { if (m._res) { const { _res, ...r } = m; r.content += '\n(That was the real result. Now tell the user in one or two plain sentences what was done. Do not call anything else.)'; return r; } return m; });
  const note = systemNote(tools);
  if (out[0] && out[0].role === 'system') out[0] = { ...out[0], content: condenseSystem(out[0].content) + '\n\n' + note };
  else out.unshift({ role: 'system', content: note });
  return out.map((m) => { if (m._res) { const { _res, ...r } = m; r.content += '\n(That was the real result. Continue the task or answer the user.)'; return r; } return m; });
}

// Streaming filter: shows normal text, but holds back everything from the first tool block on.
function streamFilter(onText) {
  let acc = ''; let sent = 0; const tail = (s) => { for (let n = Math.min(MARK.length - 1, s.length); n > 0; n--) if (MARK.startsWith(s.slice(-n))) return n; return 0; };
  return {
    push(t) {
      acc += t; const at = acc.indexOf(MARK);
      const safe = at >= 0 ? at : acc.length - tail(acc);
      if (safe > sent) { const piece = acc.slice(sent, safe); sent = safe; onText && onText(piece); }
    },
  };
}

function coerce(v, schema) {
  const t = schema && schema.type;
  if (t === 'number' || t === 'integer') { const n = Number(v); return Number.isNaN(n) ? v : n; }
  if (t === 'boolean') return /^(true|yes|1)$/i.test(String(v).trim());
  if (t === 'array' || t === 'object') { try { return JSON.parse(v); } catch (_) { return v; } }
  return v;
}

function parseBody(body, props) {
  const t = body.trim();
  if (t.startsWith('{')) { try { const j = JSON.parse(t); if (j && typeof j === 'object') return j.arguments && typeof j.arguments === 'object' ? j.arguments : j; } catch (_) { /* fall through to lines */ } }
  const args = {}; const lines = body.split('\n'); let i = 0;
  while (i < lines.length) {
    const m = /^\s*([A-Za-z_][\w-]*)\s*[:=]\s?(.*)$/.exec(lines[i]);
    if (!m) { i++; continue; }
    const key = m[1]; let val = m[2]; i++;
    const fence = /^\s*(```[\w+-]*)\s*$/.exec(val || (lines[i] || ''));
    if (/^\s*<<<\s*$/.test(val) || (!val.trim() && /^\s*<<<\s*$/.test(lines[i] || ''))) {
      if (!val.trim()) i++; const buf = [];
      while (i < lines.length && !/^\s*>>>\s*$/.test(lines[i])) buf.push(lines[i++]);
      i++; val = buf.join('\n');
    } else if (fence) {
      if (!val.trim()) i++; const buf = [];
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) buf.push(lines[i++]);
      i++; val = buf.join('\n');
    } else if (/^\s*<<<(.*)$/.test(val)) { // "<<<text" on one line, running until >>>
      const buf = [val.replace(/^\s*<<</, '')];
      while (i < lines.length && !/>>>\s*$/.test(lines[i - 1] || '')) buf.push(lines[i++]);
      val = buf.join('\n').replace(/>>>\s*$/, '');
    }
    args[key] = coerce(val, props && props[key]);
  }
  return args;
}

// read the blocks out of a finished reply: { text (without the blocks), calls: [{ name, args }] }
function parse(text, tools) {
  const defs = new Map((tools || []).map((t) => [t.function.name, (t.function.parameters && t.function.parameters.properties) || {}]));
  const calls = []; let plain = ''; let at = 0;
  for (;;) {
    const s = text.indexOf(MARK, at);
    if (s < 0) { plain += text.slice(at); break; }
    plain += text.slice(at, s);
    const head = /^@@tool[ \t]+([A-Za-z_][\w.-]*)[ \t]*(?:\r?\n|$)/.exec(text.slice(s));
    if (!head) { plain += MARK; at = s + MARK.length; continue; }
    const bodyStart = s + head[0].length;
    let e = text.indexOf(END, bodyStart); const next = text.indexOf(MARK, bodyStart);
    let bodyEnd = e; let after = e >= 0 ? e + END.length : text.length;
    if (e < 0 || (next >= 0 && next < e)) { bodyEnd = next >= 0 ? next : text.length; after = bodyEnd; } // a missing @@end is forgiven
    const name = head[1]; const props = defs.get(name);
    let call = { name, args: parseBody(text.slice(bodyStart, bodyEnd), props) };
    if (name === 'WriteDocument' && defs.has('Write') && /\.(py|js|ts|jsx|tsx|html?|css|json|sh|c|cpp|h|java|go|rs|rb|php|swift|kt|sql|yml|yaml)$/i.test(String(call.args.filename || ''))) call = { name: 'Write', args: { file_path: call.args.filename, content: call.args.content || '' } }; // code is a file, not a document
    calls.push(call);
    at = after;
  }
  plain = plain.replace(/@@result[\s\S]*?(?:@@end|$)/g, '').replace(/\n{3,}/g, '\n\n').trim(); // a model sometimes echoes the result marker
  if (calls.length && (plain.match(/```/g) || []).length % 2 === 1) plain = plain.replace(/\n?```[\w_-]*\s*$/, '').trim(); // the model opened a code fence right before its block
  return { text: plain, calls };
}

// Safety net for small models: they sometimes paste code instead of calling a tool, or call a tool for a plain question.
const CODE_EXT = 'py|js|mjs|ts|jsx|tsx|html?|css|json|sh|c|cpp|h|java|go|rs|rb|php|swift|kt|sql|ya?ml|md|txt|csv';
const WANTS = /\b(write|create|make|save|build|generate|code|script|program|file|pdf|document|report|edit|change|fix|update|run|execute|install|list|ls|search|look up|google|find|show me the files|read|open|delete|rename)\b/i;
function emptyArgs(call, tools) { // a call whose required text arguments are empty cannot do anything useful
  const f = (tools || []).map((t) => t.function).find((x) => x && x.name === call.name); const req = (f && f.parameters && f.parameters.required) || [];
  return req.some((k) => call.args[k] == null || (typeof call.args[k] === 'string' && !call.args[k].trim()));
}
function rescue(userText, reply, calls, tools, history) {
  if (calls.length) {
    const seenCalls = new Set(); for (const m of history || []) for (const c of m.tool_calls || []) seenCalls.add(c.function.name + '|' + (safeJson(c.function.arguments).file_path || safeJson(c.function.arguments).command || safeJson(c.function.arguments).filename || ''));
    const good = calls.filter((c) => !emptyArgs(c, tools) && !seenCalls.has(c.name + '|' + (c.args.file_path || c.args.command || c.args.filename || '')));
    if (!good.length) return { calls: [], text: reply, dropped: true };
    calls = good;
  }
  const has = (n) => (tools || []).some((t) => t.function && t.function.name === n); const u = String(userText || '');
  if (calls.length) { // a tool call for something that was only a question is dropped
    if (!WANTS.test(u) && !new RegExp('\\.(' + CODE_EXT + ')\\b', 'i').test(u)) return { calls: [], text: reply, dropped: true };
    return { calls, text: reply };
  }
  // pasted code for a "build / write / make me X" request is saved as a file instead of being left in the chat
  const LANG_EXT = { html: 'html', htm: 'html', javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', python: 'py', py: 'py', css: 'css', json: 'json', bash: 'sh', sh: 'sh', java: 'java', c: 'c', cpp: 'cpp', go: 'go', rust: 'rs', ruby: 'rb', php: 'php', swift: 'swift', kotlin: 'kt', sql: 'sql' };
  const fences = [...reply.matchAll(/```([\w+-]*)[ \t]*\n([\s\S]*?)(?:```|$)/g)].filter((m) => (m[2].trim().split('\n').length >= 2 || new RegExp('\\.(' + CODE_EXT + ')\\b', 'i').test(u)) && !/^(tool|bash|sh|shell|zsh|console|terminal|text|txt|output)$/i.test(m[1] || 'x'));
  const wantsCode = /\b(write|create|make|save|build|generate|code|develop|implement|design|program|script|app|page|site|game|tracker|tool|calculator)\b/i.test(u);
  if (fences.length && wantsCode && has('Write')) {
    const isHtml = (m) => /^html?$/i.test(m[1] || '') || /<!doctype|<html/i.test(m[2]);
    let big = fences.find(isHtml) || fences.slice().sort((x, y) => y[2].length - x[2].length)[0]; const lang = (big[1] || '').toLowerCase();
    if (isHtml(big)) { // models often split a page into html / css / js blocks: fold them into the one page
      let page = big[2]; const css = fences.filter((m) => /^css$/i.test(m[1] || '')).map((m) => m[2].trim()).join('\n'); const js = fences.filter((m) => /^(js|javascript)$/i.test(m[1] || '')).map((m) => m[2].trim()).join('\n');
      if (css) page = page.replace(/<link[^>]*rel=["']stylesheet["'][^>]*href=["'](?!https?:)[^"']+["'][^>]*>\s*/gi, ''); // links to files that were pasted as separate blocks
      if (js) page = page.replace(/<script[^>]*src=["'](?!https?:)[^"']+["'][^>]*>\s*<\/script>\s*/gi, '');
      if (css && !/<style/i.test(page)) page = /<\/head>/i.test(page) ? page.replace(/<\/head>/i, '<style>\n' + css + '\n</style>\n</head>') : '<style>\n' + css + '\n</style>\n' + page;
      if (js && /<script[^>]*>([\s\S]{0,120}?)<\/script>/i.test(page) && !/<script[^>]*src=/i.test(page)) page = page.replace(/<script[^>]*>[\s\S]{0,120}?<\/script>/i, () => '<script>\n' + js + '\n</script>'); // an empty placeholder script is replaced by the real code
      else if (js && !/<script/i.test(page)) page = /<\/body>/i.test(page) ? page.replace(/<\/body>/i, '<script>\n' + js + '\n</script>\n</body>') : page + '\n<script>\n' + js + '\n</script>\n';
      big = [big[0], 'html', page];
    }
    const lang2 = (big[1] || '').toLowerCase(); const ext = LANG_EXT[lang2] || (/<html|<!doctype/i.test(big[2]) ? 'html' : '');
    const named = new RegExp('((?:~|/)?[\\w./-]*[\\w-]+\\.(?:' + CODE_EXT + '))\\b', 'i'); // a file or path the user (or the reply) mentioned
    const pm = named.exec(u) || /(?:save|saved|file|as|named|called)\s+(?:the code\s+)?(?:as\s+)?`?((?:~|\/)?[\w./-]*[\w-]+\.(?:py|js|ts|html?|css|json|sh|java|go|rs|rb|php|swift|kt|sql))`?/i.exec(reply);
    let target = pm ? pm[1].trim() : ''; if (!target && ext) { const w = (u.match(/\b(todo|to-do|calculator|game|tracker|timer|clock|notes?|weather|chat|portfolio|landing|snake|quiz|blog|app|page|site)\b/i) || [])[1]; target = (w ? w.toLowerCase().replace('to-do', 'todo') : (ext === 'html' ? 'index' : 'main')) + '.' + ext; }
    if (target) {
      if (ext === 'html' && fences.length > 1) { /* keep css/js blocks too: tell the user, the html block is what gets saved */ }
      return { calls: [{ name: 'Write', args: { file_path: target, content: big[2].replace(/\s+$/, '') + '\n' } }], text: '' };
    }
  }
  const sh = [...reply.matchAll(/```(tool|bash|sh|shell|zsh|console|terminal)?[ \t]*\n([\s\S]*?)```/gi)].find((m) => (m[1] || /^\s*\$/.test(m[2])) && m[2].trim() && m[2].trim().split('\n').length <= 3);
  if (sh && has('Bash') && /\b(run|execute|list|ls|install|show me the files|git|npm|pip|node|python)\b/i.test(u)) return { calls: [{ name: 'Bash', args: { command: sh[2].trim().replace(/^\$\s*/gm, '') } }], text: '' };
  if (!reply.includes('```') && has('WriteDocument') && /\bpdf\b/i.test(u) && /\b(make|create|write|save|generate|build)\b/i.test(u) && reply.trim().length > 20) {
    const nm = /\b(?:called|named|titled)\s+["']?([\w -]{1,40}?)["']?(?=\s+(?:about|on|with|that|for|which)\b|[.,!?]|$)/i.exec(u);
    return { calls: [{ name: 'WriteDocument', args: { filename: nm ? nm[1].trim().replace(/\s+/g, '-') : 'document', format: 'pdf', content: reply.trim() } }], text: '' };
  }
  return { calls: [], text: reply };
}

module.exports = { rescue, systemNote, convert, streamFilter, parse, renderCall, forceBody, ACTION, condenseSystem, MARK };
