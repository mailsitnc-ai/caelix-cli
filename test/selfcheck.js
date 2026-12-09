'use strict';
// Self-check: a pretend AI that needs no key drives the real CLI. Writes checks/latest.json.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'caelix.js');
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const HOME = tmp('caelix-check-home-'); const WORK = tmp('caelix-check-work-');
const ENV = { ...process.env, CAELIX_HOME: HOME, CAELIX_KEYSTORE: 'file', CAELIX_DOCS: path.join(HOME, 'docs'), NO_COLOR: '', FORCE_COLOR: '' };
delete ENV.NO_COLOR; delete ENV.FORCE_COLOR;

const checks = []; const errors = [];
const pass = (name, ok, detail) => { checks.push({ name, ok: !!ok, detail: ok ? '' : String(detail || '').slice(0, 900) }); process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}\n`); };

function run(args, { input, cwd = WORK, env = ENV, cmd = process.execPath, pre = [BIN] } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, [...pre, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = ''; const timer = setTimeout(() => p.kill('SIGKILL'), 90000);
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    p.stdin.end(input || '');
  });
}
const script = (steps) => 'go PRETEND: ' + JSON.stringify(steps);
const P = ['-p', '--provider', 'pretend'];
const tool = (name, input) => ({ say: 'working', tools: [{ name, input }] });
const json = async (args, opts) => { const r = await run([...args, '--output-format', 'json'], opts); try { return { ...r, j: JSON.parse(r.out.trim().split('\n').pop()) }; } catch (_) { return { ...r, j: {} }; } };

async function main() {
  const t0 = Date.now();
  let r = await run(['--version']); const startMs = Date.now() - t0;
  pass('starts and prints its version', r.code === 0 && /^\d+\.\d+\.\d+\n$/.test(r.out), r.out + r.err);
  r = await run(['--help']); pass('help lists the commands and options', /CAELIX CLI/.test(r.out) && /--allowed-tools/.test(r.out) && /caelix keys/.test(r.out), r.out);
  r = await run(['--nonsense']); pass('an unknown option is refused with a plain message', r.code === 1 && /Unknown option/.test(r.err), r.err);

  r = await run([...P, script([{ say: 'The answer is **42**.' }])]);
  pass('one-shot mode prints only the answer', r.code === 0 && r.out === 'The answer is **42**.\n', JSON.stringify([r.out, r.err]));
  let a = await json([...P, script([{ say: 'json please' }])]);
  pass('--output-format json gives result, stop reason and session id', a.j.result === 'json please' && a.j.stop_reason === 'finished' && /^[0-9a-f-]{36}$/.test(a.j.session_id), a.out + a.err);
  r = await run([...P, '--output-format', 'stream-json', script([{ say: 'streaming' }])]);
  pass('--output-format stream-json emits one event per line', r.out.trim().split('\n').map((l) => JSON.parse(l).type).includes('text'), r.out);
  r = await run([...P], { input: 'piped words PRETEND: [{"say":"got the pipe"}]' });
  pass('reads the message from a pipe', r.out === 'got the pipe\n', r.out + r.err);

  const write = [tool('Write', { file_path: 'made.txt', content: 'made by caelix' }), { say: 'done' }];
  a = await json([...P, script(write)]);
  pass('one-shot mode does not write files without permission, and says so', !fs.existsSync(path.join(WORK, 'made.txt')) && a.j.denied.includes('Write'), a.out);
  a = await json([...P, '--allowed-tools', 'Write', script(write)]);
  pass('--allowed-tools lets that tool run', fs.existsSync(path.join(WORK, 'made.txt')), a.out + a.err);
  a = await json([...P, '--mode', 'auto', '--disallowed-tools', 'Bash(touch *)', script([tool('Bash', { command: 'touch blocked.txt' }), { say: 'done' }])]);
  pass('--disallowed-tools blocks even in auto mode', !fs.existsSync(path.join(WORK, 'blocked.txt')), a.out);
  a = await json([...P, '--mode', 'plan', script([tool('Write', { file_path: 'plan.txt', content: 'x' }), { say: 'done' }])]);
  pass('plan mode changes nothing', !fs.existsSync(path.join(WORK, 'plan.txt')), a.out);

  a = await json([...P, script([{ say: 'first turn' }])]);
  const b = await json(['-p', '--continue', script([{ say: 'second turn' }])]);
  const saved = JSON.parse(fs.readFileSync(path.join(HOME, 'sessions', a.j.session_id + '.json'), 'utf8'));
  pass('--continue carries on the last session in this folder', b.j.session_id === a.j.session_id && saved.messages.filter((m) => m.role === 'user').length === 2, JSON.stringify([a.j, b.j]));
  r = await run(['sessions']); pass('caelix sessions lists saved sessions', r.out.includes(a.j.session_id), r.out);

  fs.writeFileSync(path.join(WORK, 'notes.md'), 'The secret word is plum.\n');
  a = await json([...P, 'summarise @notes.md ' + script([{ say: 'ok' }])]);
  const att = JSON.parse(fs.readFileSync(path.join(HOME, 'sessions', a.j.session_id + '.json'), 'utf8'));
  pass('@file attaches the file to the message', JSON.stringify(att.messages).includes('The secret word is plum'), JSON.stringify(att.messages).slice(0, 400));

  const loop = 'Open the app and take a screenshot of the window.\nThen save it to the Desktop folder for later.\n'.repeat(60);
  a = await json([...P, script([{ say: loop }, { say: 'short answer' }])]);
  pass('a reply that loops is cut off and asked for again', a.j.result === 'short answer', String(a.j.result).slice(0, 200));

  a = await json([...P, '--mode', 'auto', '--verbose', script([tool('mcp__memory__memory_save', { text: 'prefers blue' }), { say: 'saved' }])]);
  pass('built-in tool servers work', /Saved \(1 memories\)/.test(a.err), a.err);
  a = await json([...P, '--mode', 'auto', '--verbose', script([tool('Bash', { command: 'printf "\\033]0;HACKED\\007\\033[2Jvisible"' }), { say: 'done' }])]);
  pass('command output cannot send control codes to the terminal', a.err.includes('visible') && !a.err.includes('\x1b]0;') && !a.err.includes('\x1b[2J'), JSON.stringify(a.err));

  const secret = 'sk-test-SELFCHECK-1234567890abcd';
  r = await run(['keys', 'add', 'openrouter'], { input: secret + '\n' });
  const list = await run(['keys', 'list']);
  const files = fs.readdirSync(HOME).filter((f) => fs.statSync(path.join(HOME, f)).isFile()).map((f) => fs.readFileSync(path.join(HOME, f), 'utf8')).join('');
  pass('keys are saved encrypted and shown only by their last 4 characters', r.code === 0 && list.out.includes('••••••••abcd') && !(r.out + list.out + files).includes(secret) && !files.includes('SELFCHECK'), r.out + r.err + list.out);
  r = await run(['keys', 'add', 'groq', 'sk-on-the-command-line']);
  pass('a key typed on the command line is refused', r.code === 1 && /shell history/.test(r.err), r.err);
  await run(['keys', 'remove', 'openrouter']); r = await run(['keys', 'list']); pass('keys can be removed', !r.out.includes('abcd'), r.out);

  if (process.platform === 'darwin') {
    const dir = tmp('caelix-check-kc-'); const service = 'CAELIX CLI selfcheck';
    const code = `const k=require(${JSON.stringify(path.join(ROOT, 'src/cli/keystore.js'))}).createKeys(process.argv[1]); if(process.argv[2]==='set') k.set('groq','gsk-keychain-roundtrip-wxyz'); process.stdout.write(k.backend()+' '+k.masked('groq'))`;
    const env = { ...ENV, CAELIX_KEYSTORE: '', CAELIX_KEYCHAIN_SERVICE: service };
    const one = await run([code, dir, 'set'], { env, pre: ['-e'] }); const two = await run([code, dir], { env, pre: ['-e'] });
    pass('macOS Keychain holds the master key and the saved key can be read back', one.out === 'keychain ••••••••wxyz' && two.out === one.out && !fs.readFileSync(path.join(dir, 'keys.enc.json'), 'utf8').includes('gsk-'), one.out + one.err + two.out + two.err);
    try { execFileSync('/usr/bin/security', ['delete-generic-password', '-a', 'caelix-cli', '-s', service], { stdio: 'ignore' }); } catch (_) {}
  }

  if (require('../src/cli/browser').findBrowser()) {
    fs.writeFileSync(path.join(WORK, 'page.html'), '<!doctype html><title>Check page</title><h1>Hello from CAELIX</h1><button onclick="document.querySelector(\'h1\').textContent=\'Clicked now\'">Go</button><canvas id="empty" width="100" height="80"></canvas><script>console.error("deliberate failure")</script>');
    a = await json([...P, '--verbose', script([tool('LookAtPage', { target: 'page.html', clicks: ['Go'] }), { say: 'looked' }])]);
    const s = JSON.parse(fs.readFileSync(path.join(HOME, 'sessions', a.j.session_id + '.json'), 'utf8'));
    const seen = (s.messages.find((m) => m.role === 'tool') || {}).content || '';
    pass('sees a page it built: console errors, clicks, elements and blank canvases', /Title: Check page/.test(seen) && /deliberate failure/.test(seen) && /Clicked now/.test(seen) && /click "Go": done/.test(seen) && /canvas #empty is one flat colour/.test(seen), seen);
    a = await json([...P, '--mode', 'auto', script([tool('WriteDocument', { filename: 'report', content: '# Report\n\nBody', format: 'pdf' }), { say: 'made' }])]);
    const pdf = path.join(HOME, 'docs', 'report.pdf');
    pass('makes a PDF document', fs.existsSync(pdf) && fs.readFileSync(pdf).subarray(0, 4).toString() === '%PDF', a.out + a.err);
  } else process.stdout.write('skip page and PDF checks: no Chrome-family browser found\n');

  const providers = require('../src/engine/providers');
  const kept = [{ id: 'a/b:free' }, { id: 'x-free' }, { id: 'paid/model' }, { id: 'priced', free: true }, { id: 'google/lyria-3', free: true }].filter(providers.usableWithoutKey).map((m) => m.id);
  pass('with no key, only free chat models are tried', kept.join(',') === 'a/b:free,x-free,priced', kept.join(','));

  { const http = require('http'); let sawAuth = ''; let sawModel = '';
        const gw = http.createServer((req, res) => {
          sawAuth = req.headers.authorization || '';
          if (req.url === '/v1/models') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'llama-3.3-70b' }] })); return; }
          let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { sawModel = JSON.parse(b).model; } catch {} res.setHeader('Content-Type', 'text/event-stream');
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hello from the gateway' } }] }) + '\n\n'); res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 4 } }) + '\n\n'); res.end('data: [DONE]\n\n'); });
        });
        await new Promise((r) => gw.listen(0, '127.0.0.1', r)); const gwBase = 'http://127.0.0.1:' + gw.address().port + '/v1';
        let said = ''; let ok = false; let ids = [];
        try {
          ids = (await providers.listModels('freellmapi', 'freellmapi-test1234', { freellmapi: gwBase }, { force: true })).map((m) => m.id);
          await providers.streamChat({ provider: 'freellmapi', key: 'freellmapi-test1234', base: gwBase, model: 'auto', messages: [{ role: 'user', content: 'hi' }], onText: (t) => { said += t; } }); ok = true;
        } catch (e) { said = String(e.message); }
        gw.close();
        pass('FreeLLMAPI: lists the gateway models plus auto, sends the key, and streams an answer', ok && said === 'hello from the gateway' && ids.includes('llama-3.3-70b') && ids.includes('auto') && ids.includes('auto:fast') && sawAuth === 'Bearer freellmapi-test1234' && sawModel === 'auto', JSON.stringify({ ids, sawAuth: sawAuth.slice(0, 14), sawModel, said }));
        { const cand = providers.routeCandidates('auto/coding', { freellmapi: [{ id: 'codestral-latest', provider: 'freellmapi' }, { id: 'auto', provider: 'freellmapi' }, { id: 'llama-3.3-70b', provider: 'freellmapi' }] }); pass('OmniRoute: from FreeLLMAPI it only ever picks its own auto', cand.length === 1 && cand[0].model === 'auto', JSON.stringify(cand)); }
      { const ag = require('../src/engine/agent'); const bad = [{ role: 'user', content: 'x' }, { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'Write', arguments: '{"path":"a.txt","content":"cut off in the mi' } }, { id: 'b', type: 'function', function: { name: 'Read', arguments: '{"path":"ok.txt"}' } }] }];
        const fixed = ag.prepareMessages(bad); pass('a tool call with cut-off JSON is repaired before it is sent, and the good one is kept', fixed[1].tool_calls[0].function.arguments === '{}' && fixed[1].tool_calls[1].function.arguments === '{"path":"ok.txt"}' && bad[1].tool_calls[0].function.arguments.includes('cut off')); }
      { const http = require('http'); const ag = require('../src/engine/agent'); const seen = [];
        const gw = http.createServer((req, res) => {
          if (req.url.endsWith('/models')) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'aa-model' }, { id: 'bb-model' }] })); return; }
          let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { let m = ''; try { m = JSON.parse(b).model; } catch {} seen.push(m); res.setHeader('Content-Type', 'text/event-stream');
            if (m !== 'aa-model') res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'second model answered' } }] }) + '\n\n');
            res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n'); res.end('data: [DONE]\n\n'); });
        });
        await new Promise((r) => gw.listen(0, '127.0.0.1', r)); const gwb = 'http://127.0.0.1:' + gw.address().port + '/v1'; const ev = [];
        const env = { connected: () => ['coarena'], getCreds: () => ({ key: 'k', base: gwb }), bases: () => ({ coarena: gwb }), emit: (e) => ev.push(e), signal: undefined };
        let said = ''; let got = null; let err = '';
        try { got = await ag.routeAcross('auto', env, { messages: [{ role: 'user', content: 'hi' }] }, (t) => { said += t; }); } catch (e) { err = e.message; }
        gw.close();
        const routes = ev.filter((e) => e.type === 'route').map((e) => e.model); const fails = ev.filter((e) => e.type === 'route_fail');
        pass('OmniRoute: a model that returns an empty reply is skipped and the next model answers', !err && got && got.text === 'second model answered' && said === 'second model answered' && routes.join(',') === 'aa-model,bb-model' && fails.length === 1 && /empty/.test(fails[0].error), JSON.stringify({ err, routes, fails: fails.map((f) => f.error), said }));
        pass('an empty reply is recognised, a reply with words or a tool call is not', ag.emptyReply({ text: '  ', toolCalls: [] }) && !ag.emptyReply({ text: 'x', toolCalls: [] }) && !ag.emptyReply({ text: '', toolCalls: [{ id: 1 }] })); }
      { const http = require('http'); const la = require('../src/engine/localagent'); let log = []; let sawAuth = ''; let badFirst = 0; let size = '1.5B'; let capped = false; let gen = []; let loopy = ''; let sentChunks = 0;
        const ol = http.createServer((req, res) => { sawAuth = req.headers.authorization || sawAuth; let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch {}
          const json = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
          if (req.url === '/api/tags') return json({ models: [{ name: 'other:latest', details: { parameter_size: '3B' } }, { name: 'arka:latest', details: { parameter_size: '1.5B' } }] });
          if (req.url === '/api/show') return json({ capabilities: ['completion', 'tools'], details: { parameter_size: size }, parameters: 'stop                           "<|im_end|>"\ntemperature 0.25' });
          if (req.url === '/api/generate') { gen.push(j); return json({ done: true }); }
          log.push({ url: req.url, j }); const sys = j.messages[0].content; const last = j.messages[j.messages.length - 1].content;
          let content = 'local answer';
          if (/You plan a/.test(sys)) content = JSON.stringify({ pages: Array.from({ length: Number(/exactly (\d+)/.exec(sys)[1]) }, (_, k) => 'Topic ' + String.fromCharCode(65 + k)) });
          else if (j.format) content = badFirst-- > 0 ? '{"tool":"Bash","arguments":{' : JSON.stringify({ tool: 'Bash', arguments: { command: 'df -h /' } });
          else if (/ONE page of a larger document|ONE slide/.test(sys)) content = '# Part ' + log.length + '\n\n' + 'Planets circle the sun at different distances. Their moons differ in size and age. Gravity keeps each of them in place over time.';
          else if (/complete, working code/.test(sys)) content = '```html\n<!DOCTYPE html>\n<html><head></head><body></body></html>\n```\n```css\nbody{color:red}\n```';
          else if (/report what was done/.test(sys)) content = 'It worked.';
          else if (/You edit a file/.test(sys)) content = '```python\ndef add(a, b):\n    return a + b\n```';
          if (loopy) { res.setHeader('Content-Type', 'application/x-ndjson'); let n = 0; const t = setInterval(() => { res.write(JSON.stringify({ message: { content: loopy } }) + '\n'); if (++n > 400) { clearInterval(t); res.end(); } }, 1); res.on('close', () => { sentChunks = n; clearInterval(t); }); return; }
          if (j.stream) { res.setHeader('Content-Type', 'application/x-ndjson'); res.write(JSON.stringify({ message: { content } }) + '\n'); res.end(JSON.stringify({ done: true, done_reason: capped ? 'length' : 'stop', prompt_eval_count: 5, eval_count: 3, message: { content: '' } }) + '\n'); }
          else json({ done: true, done_reason: 'stop', message: { content } }); }); });
        await new Promise((r) => ol.listen(0, '127.0.0.1', r)); const root = 'http://127.0.0.1:' + ol.address().port;
        const fn = (name, props, required) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: props, required } } });
        const S = { type: 'string' };
        const defs = [fn('Read', { file_path: S }, ['file_path']), fn('Bash', { command: S }, ['command']), fn('Write', { file_path: S, content: S }, ['file_path', 'content']), fn('WriteDocument', { filename: S, content: S, format: { type: 'string', enum: ['md', 'txt', 'html', 'pdf'] } }, ['filename', 'content'])];
        const long = 'You are CAELIX in Code mode. ' + 'Many rules. '.repeat(300) + '\nWorking directory: /tmp\nPlatform: darwin';
        const ask = async (text, extra) => { let shown = ''; log = []; const out = await providers.streamChat({ provider: 'local', key: '', base: root + '/v1', model: 'arka', messages: [{ role: 'system', content: long }, { role: 'user', content: text }, ...(extra || [])], tools: defs, onText: (t) => { shown += t; } }); return { out, shown, log }; };
        const st = await providers.localStatus(root + '/v1'); const lm = await providers.listModels('local', '', { local: root + '/v1' }, { force: true });
        pass('Local provider: arka on localhost:11434 is the default, discovered first from /api/tags, no key', providers.byId('local').defaultModel === 'arka' && providers.byId('local').base === 'http://localhost:11434/v1' && st.online && st.hasDefault && lm[0].id === 'arka' && lm.every((m) => m.local), JSON.stringify(lm.map((m) => m.id)));
        const c = await ask('tell me a fun fact'); const o = c.log[0].j.options;
        pass('Local provider: chat uses the native API with Arka v2 sampling (0.15 / 1.08 / 64 / 4096 / 2048), no added stop words, and the Arka prompt', c.log[0].url === '/api/chat' && o.temperature === 0.15 && o.repeat_penalty === 1.08 && o.repeat_last_n === 64 && o.num_ctx === 4096 && o.num_predict === 2048 && !('stop' in o) && c.log[0].j.messages[0].content.startsWith('You are Arka, a sharp local AI coding and reasoning assistant built by Shivam, running inside the CAELIX agent app') && c.log[0].j.messages.length === 2 && c.out.text === 'local answer' && c.shown === 'local answer' && !c.out.toolCalls.length && sawAuth === '', JSON.stringify(o));
        badFirst = 1; const a = await ask('how much disk space is free?');
        pass('Local provider: malformed tool JSON is sent back once for correction, then runs as one checked call', a.log.length === 2 && /rejected/.test(a.log[1].j.messages.slice(-1)[0].content) && !!a.log[0].j.format && a.out.toolCalls.length === 1 && a.out.toolCalls[0].name === 'Bash' && JSON.parse(a.out.toolCalls[0].args).command === 'df -h /', JSON.stringify(a.out.toolCalls));
        badFirst = 9; const a2 = await ask('how much disk space is free?'); badFirst = 0;
        pass('Local provider: it retries only once, then says so instead of running a broken call', a2.log.length === 2 && !a2.out.toolCalls.length && /valid tool call/.test(a2.out.text), a2.out.text);
        const d = await ask('make a 3 page pdf about the solar system'); const da = d.out.toolCalls[0] ? JSON.parse(d.out.toolCalls[0].args) : {};
        pass('Local provider: a multi-page PDF is planned first (strict outline, 250 tokens), then written one page per request (280 tokens, kept loaded 30m), and becomes ONE WriteDocument call with exactly that many distinct pages', d.out.toolCalls.length === 1 && d.log.length === 4 && /exactly 3/.test(d.log[0].j.messages[0].content) && d.log[0].j.format.properties.pages.minItems === 3 && d.log[0].j.options.num_predict === 250 && d.log.slice(1).every((x) => x.j.options.num_predict === 280 && x.j.keep_alive === '30m') && da.format === 'pdf' && da.filename === 'solar-system' && da.content.split(la.PAGE_BREAK).length === 3 && ['Topic A', 'Topic B', 'Topic C'].every((t, k) => da.content.split(la.PAGE_BREAK)[k].includes('## ' + t)) && !/contents/i.test(da.content), JSON.stringify({ n: d.out.toolCalls.length, f: da.filename, reqs: d.log.length }));
        { const five = await ask("Create a 5-page PDF guide titled 'Beginner's Guide to Python'"); const fa = five.out.toolCalls[0] ? JSON.parse(five.out.toolCalls[0].args) : {}; const pg = (fa.content || '').split(la.PAGE_BREAK);
          pass('Local provider: a titled 5-page guide has exactly 5 pages, the title only once (page 1), and no table of contents', pg.length === 5 && fa.filename === 'beginner-s-guide-to-python' && (fa.content.match(/Beginner's Guide to Python/g) || []).length === 1 && pg[0].trim().startsWith("# Beginner's Guide to Python") && !/contents/i.test(fa.content), JSON.stringify([pg.length, fa.filename]));
          const dirty = "# Beginner's Guide to Python\n\n## Table of Contents\n- One\n- Two\n\nPython is a language people use every day.\n\n```python\n# a comment\nx = 1\n```";
          pass('Local provider: a page that repeats the title or a contents list is cleaned, code comments are kept, and a cut-off page ends on a complete line', la.cleanPage(dirty, "Beginner's Guide to Python") === 'Python is a language people use every day.\n\n```python\n# a comment\nx = 1\n```' && la.cleanPage('## Intro\nText.', '') === 'Text.' && la.endCleanly('First idea.\nSecond is half writt') === 'First idea.' && la.endCleanly('Try:\n```python\nx = 1\ny = 2 +') === 'Try:\n```python\nx = 1\n```');
          const { fixFences } = require('../src/engine/mdfix'); const lit = '- Example:\n  ```python\n  for i in range(3):\n      print(i)\n  ```\n- next\n\nIntro: ```js\nlet a=1\n```\n';
          pass('PDF Markdown: fences indented inside lists or glued to text are moved to the left margin with blank lines around them', /^```python$/m.test(fixFences(lit)) && !/^[ \t]+```/m.test(fixFences(lit)) && /Intro:\n\n```js/.test(fixFences(lit)) && fixFences('plain `code` stays\n') === 'plain `code` stays\n'); }
        { const cap = await ask('can you write pdfs'); const cap2 = await ask('Can you make a ppt?'); const sl = await ask('make a ppt on the solar system'); const sa = sl.out.toolCalls[0] ? JSON.parse(sl.out.toolCalls[0].args) : {}; const dd = await ask('make a 3-page PDF summary of Python basics'); const sm = await ask('hello');
          pass('Local provider: "can you write pdfs" is answered yes by CAELIX without calling the model or making a file; a real request still makes the PDF', cap.log.length === 0 && !cap.out.toolCalls.length && /^Yes\. I can create PDFs/.test(cap.out.text) && /PowerPoint files are not supported/.test(cap2.out.text) && cap2.log.length === 0 && dd.out.toolCalls.length === 1 && JSON.parse(dd.out.toolCalls[0].args).format === 'pdf', JSON.stringify([cap.out.text, dd.out.toolCalls.length]));
          pass('Local provider: "make a ppt" becomes one WriteDocument call of slide pages (PDF) with a plain note that PowerPoint is not supported', sl.out.toolCalls.length === 1 && sa.format === 'pdf' && sa.filename === 'solar-system' && sa.content.split(la.PAGE_BREAK).length === 5 && /cannot write PowerPoint/.test(sl.out.text) && /slide/.test(sl.log[1].j.messages[0].content), JSON.stringify([sa.filename, sl.out.text]));
          pass('Local provider: the chat prompt tells Arka it runs inside CAELIX and can create PDFs, slides and files, and a plain greeting is not turned into a tool call', /inside the CAELIX agent app/.test(sm.log[0].j.messages[0].content) && /CAN create PDFs/.test(sm.log[0].j.messages[0].content) && !sm.out.toolCalls.length && la.ARKA_SYSTEM === sm.log[0].j.messages[0].content, sm.out.text); }
        const w = await ask('build me a to-do tracker app'); const wa = w.out.toolCalls[0] ? JSON.parse(w.out.toolCalls[0].args) : {};
        pass('Local provider: a build request becomes one Write call with the whole page', w.out.toolCalls.length === 1 && wa.file_path === 'todo.html' && /<style>\s*body\{color:red\}/.test(wa.content), JSON.stringify(wa));
        const after = await ask('how much disk space is free?', [{ role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'Bash', arguments: '{"command":"df -h /"}' } }] }, { role: 'tool', tool_call_id: 't1', content: '10Gi free' }]);
        pass('Local provider: after the tool runs it reports the real result itself and does not call again', /Ran `df -h \/`/.test(after.out.text) && /10Gi free/.test(after.out.text) && !after.out.toolCalls.length && after.log.length === 0, after.out.text);
        { const asked = 'read calc.py, then fix the bug in add, then run it'; const call = (id, name, args, result) => [{ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, { role: 'tool', tool_call_id: id, content: result }];
          const s1 = await ask(asked); const h1 = call('a', 'Read', { file_path: 'calc.py' }, '     1\tdef add(a, b):\n     2\t    return a - b');
          const s2 = await ask(asked, h1); const h2 = [...h1, ...call('b', 'Write', { file_path: 'calc.py', content: 'x' }, 'Updated calc.py (2 lines)')];
          const s3 = await ask(asked, h2); const s4 = await ask(asked, [...h2, ...call('c', 'Bash', { command: "python3 'calc.py'" }, '(no output)')]);
          const one = (x) => (x.out.toolCalls.length === 1 ? [x.out.toolCalls[0].name, JSON.parse(x.out.toolCalls[0].args)] : ['none', {}]);
          pass('Local provider: chains up to three steps (read, then edit, then run), one call at a time, then reports', one(s1)[0] === 'Read' && one(s2)[0] === 'Write' && one(s2)[1].content === 'def add(a, b):\n    return a + b' && s2.log[0].j.options.repeat_penalty === 1 && s2.log[0].j.options.temperature === 0.15 && one(s3)[0] === 'Bash' && one(s3)[1].command === "python3 'calc.py'" && !s4.out.toolCalls.length && /Read calc\.py\./.test(s4.out.text) && /Updated calc\.py/.test(s4.out.text) && /Ran `python3/.test(s4.out.text) && s4.log.length === 0, JSON.stringify([one(s1), one(s2), one(s3), s4.out.text]));
          const big = await ask(asked, call('a', 'Read', { file_path: 'calc.py' }, '     1\t' + 'x = 1; '.repeat(900))); const er = await ask(asked, call('a', 'Read', { file_path: 'calc.py' }, 'Error: ENOENT'));
          pass('Local provider: never rewrites a file too large for it, and stops the chain when a step fails', !big.out.toolCalls.length && /too large/.test(big.out.text) && !er.out.toolCalls.length, big.out.text); }
        { const ag = require('../src/engine/agent'); const { newRuntime } = require('../src/engine/runtime'); const cfg = require('../src/engine/config'); const os2 = require('os'); const tmpd = require('fs').mkdtempSync(require('path').join(os2.tmpdir(), 'lc-'));
          const rt = newRuntime({ provider: 'local', model: 'arka', cwd: tmpd, mode: 'default', kind: 'chat' }); const events = []; log = []; capped = true;
          await ag.runTurn(rt, { userDir: tmpd, docsDir: tmpd, settings: cfg.loadSettings(tmpd, tmpd), signal: new AbortController().signal, getCreds: () => ({ key: '', base: root + '/v1' }), connected: () => [], bases: () => ({}), ask: async () => ({ decision: 'deny' }), emit: (e) => events.push(e) }, 'Tell me a short science joke'); capped = false;
          pass('Local provider: a reply that hits the length cap is kept as is, never continued', log.length === 1 && events.filter((e) => e.type === 'stop').map((e) => e.reason).join() === 'finished' && !events.some((e) => e.type === 'info'), JSON.stringify({ calls: log.length, ev: events.filter((e) => e.type === 'stop' || e.type === 'info') })); }
        { const run = async (chunk) => { loopy = chunk; sentChunks = 0; const x = await ask('tell me about the sun'); await new Promise((r) => setTimeout(r, 60)); loopy = ''; return { ...x, sent: sentChunks }; };
          const lines = await run('Hello there friend\n'); const para = await run('The sun is a star at the centre of our system.\n\n'); const sent = await run('I am here to help you today. ');
          pass('Local provider: a looping reply is aborted mid-stream and trimmed at the first repeat (lines, paragraphs, sentences)', lines.out.text === 'Hello there friend' && lines.shown.trim() === 'Hello there friend' && para.out.text === 'The sun is a star at the centre of our system.' && para.shown.trim() === para.out.text && sent.out.text === 'I am here to help you today.' && [lines, para, sent].every((x) => x.sent > 0 && x.sent < 100), JSON.stringify([lines.out.text, para.shown, sent.out.text, lines.sent, para.sent, sent.sent]));
          const clean = 'def f(a):\n    if a:\n        return 1\n    return 0\n\ndef g(a):\n    if a:\n        return 1\n    return 0\n\nx = {\n  }\n  }\n  }\n';
          pass('Local provider: normal code and normal prose are not treated as loops', la.repeatCut(clean, true) === -1 && la.repeatCut('One idea.\n\nAnother idea.\n\n- a\n- b\n- c\n', false) === -1 && la.repeatCut('print(1)\nprint(2)\nprint(2)\n', true) === -1);
          const w2 = await ask('write hello.py that prints hi'); const wo = w2.log[0].j.options; log = []; gen = [];
          await providers.localReload(root + '/v1');
          pass('Local provider: code uses Arka v2 sampling, and Update Arka unloads then reloads the model', wo.repeat_penalty === 1.08 && !('stop' in wo) && wo.repeat_last_n === 64 && wo.temperature === 0.15 && wo.num_predict === 2048 && gen.length === 2 && gen[0].keep_alive === 0 && gen[1].model === 'arka' && gen[1].keep_alive === '30m', JSON.stringify({ wo, gen })); }
        pass('Local provider: tool calls are checked strictly against their schema', /missing/.test(la.validate({ name: 'Bash', args: {} }, defs)) && /must be a string/.test(la.validate({ name: 'Bash', args: { command: 3 } }, defs)) && /one of/.test(la.validate({ name: 'WriteDocument', args: { filename: 'a', content: 'b', format: 'exe' } }, defs)) && /unknown argument/.test(la.validate({ name: 'Bash', args: { command: 'ls', x: 1 } }, defs)) && /no tool/.test(la.validate({ name: 'Nope', args: {} }, defs)) && la.validate({ name: 'Bash', args: { command: 'ls' } }, defs) === '');
        ol.close(); const off = await providers.localStatus(root + '/v1'); let offErr = ''; try { await providers.streamChat({ provider: 'local', key: '', base: root + '/v1', model: 'arka', messages: [{ role: 'user', content: 'hi' }] }); } catch (e) { offErr = e.message; }
        pass('Local provider: when the server is off it explains how to start it instead of crashing', !off.online && /ollama serve/.test(offErr) && /ollama run arka/.test(offErr), offErr);
        let bad = ''; try { await providers.streamChat({ provider: 'local', key: '', base: 'https://example.com/v1', model: 'arka', messages: [{ role: 'user', content: 'hi' }] }); } catch (e) { bad = e.message; }
        const badSt = await providers.localStatus('https://example.com');
        pass('Local provider: refuses any address that is not this computer (nothing leaves localhost)', /only talks to this computer/.test(bad) && !badSt.online && providers.isLoopback('http://[::1]:11434') && !providers.isLoopback('http://localhost.evil.com/v1') && !providers.isLoopback('http://10.0.0.5:11434'), bad);
        pass('Local provider: OmniRoute never routes to it', providers.routeCandidates('auto', { local: [{ id: 'arka', provider: 'local', free: true }] }).length === 0); }
      const fp = providers.byId('freellmapi'); pass('FreeLLMAPI: provider defaults to the local gateway and its address can be changed', fp && fp.base === 'http://localhost:3001/v1' && fp.editableBase === true);
      }
  
  const { layout } = require('../src/cli/input'); const { createRenderer } = require('../src/cli/markdown');
  const l = layout('abcdef\ngh', 7, 4);
  pass('the editor wraps long input and keeps the cursor in the right place', l.rows.join('|') === 'abcd|ef|gh' && l.at.row === 2 && l.at.col === 0, JSON.stringify(l));
  const md = createRenderer();
  pass('Markdown is drawn for the terminal', [md.line('# Title'), md.line('- item **bold**'), md.line('```js'), md.line('**not bold**'), md.line('```')].join('\n') === 'Title\n• item bold\n┌─ js\n│ **not bold**\n└─');

  await teamAndTesting();

  if (process.platform !== 'win32') await interactive();
  else process.stdout.write('skip interactive checks on Windows\n');

  const mem = await run(['-e', `require(${JSON.stringify(path.join(ROOT, 'src/cli/main.js'))}); require(${JSON.stringify(path.join(ROOT, 'src/cli/repl.js'))}); process.stdout.write(String(process.memoryUsage().rss))`], { pre: [] });
  const report = { passed: checks.filter((x) => x.ok).length, total: checks.length, errors, startMs, memoryMB: Math.round(Number(mem.out) / 1048576), node: process.versions.node, at: new Date().toISOString(), checks };
  fs.mkdirSync(path.join(ROOT, 'checks'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'checks', 'latest.json'), JSON.stringify(report, null, 2));
  fs.rmSync(HOME, { recursive: true, force: true }); fs.rmSync(WORK, { recursive: true, force: true });
  process.stdout.write(`\n${report.passed === report.total && !errors.length ? 'PASS' : 'FAIL'} ${report.passed}/${report.total} · start ${startMs} ms · memory ${report.memoryMB} MB\n`);
  process.exit(report.passed === report.total && !errors.length ? 0 : 1);
}

// team mode and model testing, against a fake provider on this computer
async function teamAndTesting() {
  const server = await require('./fake_server').start();
  const env = { ...ENV, CAELIX_COARENA_API_KEY: 'fake-key-for-selfcheck' };
  const go = (args, o = {}) => run(args, { env, ...o });
  await go(['keys', 'base', 'coarena', server.url]);
  const M = (m) => 'coarena/' + m;

  let r = await go(['test', M('good-model'), M('no-tools-model'), M('broke-model'), '--output-format', 'json']);
  let rows = {}; try { for (const x of JSON.parse(r.out).results) rows[x.model] = x; } catch (_) {}
  pass('caelix test reports which models reply and which can use tools', r.code === 1 && rows['good-model'] && rows['good-model'].ok && rows['good-model'].tools === true && rows['no-tools-model'].ok && rows['no-tools-model'].tools === false && !rows['broke-model'].ok && rows['broke-model'].verdict === 'needs credits', r.out + r.err);
  r = await go(['test', 'coarena', '--match', 'good', '--no-tools']);
  pass('caelix test <provider> tests its models, and --match narrows them', r.code === 0 && /good-model/.test(r.out) && /1 of 1 work/.test(r.out) && !/broke/.test(r.out), r.out + r.err);
  r = await go(['test', 'coarena', '--limit', '2']);
  pass('a long list is capped, and says how many were left out', /of 2 work/.test(r.out) && /4 more not tested/.test(r.out), r.out + r.err);
  r = await go(['test', 'groq/some-model']);
  pass('testing a provider without a key says how to add one', r.code === 1 && /caelix keys add groq/.test(r.out), r.out + r.err);

  const dir = tmp('caelix-check-team-');
  r = await go(['team', 'set', M('coder-model'), M('reviewer-model')]);
  const shown = await go(['team', 'status']);
  pass('caelix team saves the coder and reviewer', r.code === 0 && /Team mode on/.test(shown.out) && /coder-model/.test(shown.out) && /reviewer-model/.test(shown.out), r.out + r.err + shown.out);
  server.seen.length = 0;
  let a = await json(['-p', '--mode', 'acceptEdits', 'write the file'], { env, cwd: dir });
  pass('team mode: the coder writes and the reviewer checks it', a.j.result === 'Draft written.' && /APPROVED/.test(a.j.review || '') && server.seen.map((s) => s.model).join(',') === 'coder-model,coder-model,reviewer-model', a.out + a.err + JSON.stringify(server.seen));
  a = await json(['-p', '--mode', 'acceptEdits', '--reviewer', M('strict-reviewer'), 'write the file'], { env, cwd: tmp('caelix-check-team2-') });
  pass('team mode: changes asked for by the reviewer are made', a.j.result === 'Fixed after review.' && /CHANGES NEEDED/.test(a.j.review || ''), a.out + a.err);
  server.seen.length = 0;
  a = await json(['-p', '--no-team', '--model', M('good-model'), 'hello'], { env, cwd: dir });
  pass('--no-team skips the saved team', a.j.result === 'ready' && server.seen.every((s) => s.model === 'good-model') && !a.j.review, a.out + a.err);
  r = await go(['team', 'off']); const off = await go(['team', 'status']);
  pass('team mode can be turned off', /Team mode off/.test(off.out), off.out);
  r = await go(['-p', '--team', 'x'], { env: { ...env, CAELIX_HOME: tmp('caelix-check-empty-') } });
  pass('--team without a reviewer says what to do', r.code === 1 && /needs a reviewer/.test(r.err), r.err);

  if (process.platform !== 'win32') {
    const t = await pty(['--model', M('good-model')], [{ expect: '● Manual' }, { send: '/team\r' }, { expect: 'one model writes' }, { send: '3' }, { expect: 'Turn team mode off' }, { send: '\x1b' }, { sleep: 0.9 }, { expect: 'Team mode on' }, { expect: '· team' }, { send: '/team off\r' }, { expect: 'Team mode off' }, { send: '/test ' + M('good-model') + '\r' }, { expect: 'tools ✔' }, { expect: '1 of 1 work' }, { send: '/test ' + M('good-model') + ' ' + M('no-tools-model') + '\r' }, { expect: 'Switch to one of the working models?' }, { send: '2' }, { expect: 'Now using coarena / no-tools-model' }, { send: '\x04' }], dir, env);
    pass('interactive: the /team menu and /test work, and a working model can be switched to', t.ok && t.exit === 0, tail(t));
  }
  server.close();
}

async function pty(args, steps, cwd = WORK, env = ENV) {
  const r = await run([], { cmd: 'python3', pre: [path.join(__dirname, 'drive_terminal.py')], input: JSON.stringify({ argv: [process.execPath, BIN, ...args], cwd, steps }), env: { ...env, TERM: 'xterm-256color' } });
  try { return JSON.parse(r.out); } catch (_) { errors.push('terminal driver: ' + r.err.slice(0, 500)); return { ok: false, screen: r.err }; }
}
const tail = (r) => JSON.stringify(r.failed) + '\n' + r.screen.slice(-700);

async function interactive() {
  const dir = tmp('caelix-check-tty-');
  const A = ['--provider', 'pretend'];
  const enter = '\r';
  let r = await pty(A, [{ expect: 'CAELIX CLI' }, { expect: '● Manual' }, { send: '/he' }, { expect: '/help' }, { send: '\t' + enter }, { expect: '/resume' }, { expect: '● Manual' }, { send: '/exit' + enter }], dir);
  pass('interactive: banner, command suggestions, tab completion, /help and /exit', r.ok && r.exit === 0, tail(r));

  const ask = script([tool('Bash', { command: 'node -e "require(\'fs\').writeFileSync(\'approved.txt\',\'y\')"' }), { say: 'Ran it for you.' }]);
  r = await pty(A, [{ expect: '● Manual' }, { send: ask + enter }, { expect: 'needs your OK' }, { expect: 'Allow it?' }, { send: enter }, { expect: 'Ran it for you.' }, { expect: '● Manual' }, { send: '\x03' }, { send: '\x03' }], dir);
  pass('interactive: asks before a command, runs it when approved, ctrl+c twice leaves', r.ok && r.exit === 0 && fs.existsSync(path.join(dir, 'approved.txt')), tail(r));

  const no = script([tool('Write', { file_path: 'refused.txt', content: 'no' }), { say: 'Understood, not writing.' }]);
  r = await pty(A, [{ expect: '● Manual' }, { send: no + enter }, { expect: 'Allow it?' }, { send: '\x1b' }, { sleep: 0.7 }, { expect: 'Understood' }, { expect: '● Manual' }, { send: '\x04' }], dir);
  pass('interactive: esc refuses an action and nothing is written', r.ok && !fs.existsSync(path.join(dir, 'refused.txt')), tail(r));

  r = await pty(A, [{ expect: '● Manual' }, { send: '\x1b[Z' }, { expect: '● Accept edits' }, { send: script([tool('Write', { file_path: 'auto.txt', content: 'line one' }), { say: 'Written.' }]) + enter }, { expect: '+ line one' }, { expect: 'Written.' }, { expect: '● Accept edits' }, { send: '\x04' }], dir);
  pass('interactive: shift+tab changes mode and file changes show as a diff', r.ok && fs.existsSync(path.join(dir, 'auto.txt')), tail(r));

  r = await pty(A, [{ expect: '● Manual' }, { send: '\x1b[200~alpha line\rbeta line\x1b[201~' }, { sleep: 0.6 }, { expect: 'beta line' }, { send: '\x03' }, { send: '!echo from-the-shell' + enter }, { expect: '\nfrom-the-shell' }, { send: '\x04' }], dir);
  pass('interactive: pasted lines are not sent early, and !command runs in the shell', r.ok && !r.screen.includes('Pretend AI here'), tail(r));

  const slow = script([tool('Bash', { command: 'sleep 20' }), { say: 'should not appear' }]);
  const started = Date.now();
  r = await pty([...A, '--mode', 'auto'], [{ expect: '● Auto' }, { send: slow + enter }, { expect: 'esc to interrupt' }, { sleep: 1 }, { send: '\x1b' }, { expect: 'Interrupted' }, { expect: '● Auto' }, { send: '\x04' }], dir);
  pass('interactive: esc interrupts a running turn', r.ok && Date.now() - started < 18000, tail(r));

  r = await pty(['--continue'], [{ expect: 'resumed' }, { expect: '● ' }, { send: '/context' + enter }, { expect: 'context about' }, { send: '/diff' + enter }, { expect: 'No file changes' }, { send: '/model' + enter }, { expect: 'Choose a provider' }, { send: '\x1b' }, { sleep: 0.9 }, { send: '/nope' + enter }, { expect: 'Unknown command' }, { send: '\x04' }], dir);
  pass('interactive: --continue replays the session; /context, /diff, /model and unknown commands answer', r.ok && r.exit === 0, tail(r));
  fs.rmSync(dir, { recursive: true, force: true });
}

process.on('uncaughtException', (e) => { errors.push(String(e.stack || e)); console.error(e); process.exit(1); });
main();
