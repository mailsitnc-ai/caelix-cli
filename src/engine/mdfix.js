'use strict';
// Small models indent code fences inside bullet lists and glue them to the text before them. A Markdown renderer then
// shows the backticks literally. This pulls each fence out to the left margin with blank lines around it, so it
// always renders as a code box. Also closes a fence the model never closed.
function fixFences(src) {
  const out = []; let open = null; // open = { indent, ch }
  for (const raw of String(src).split('\n')) {
    let line = raw;
    if (open) {
      const close = new RegExp('^\\s*' + open.ch + '{3,}\\s*$').test(line);
      if (close) { out.push('```', ''); open = null; continue; }
      out.push(line.replace(new RegExp('^ {0,' + open.indent + '}'), '')); continue;
    }
    const glued = /^(.*[^\s`~].*?)[ \t]*(`{3,}|~{3,})([\w+#.-]*)[ \t]*$/.exec(line); // "- Example: ```python"
    if (glued && !/`/.test(glued[1]) && !/^\s*(`{3,}|~{3,})/.test(line)) { out.push(glued[1], ''); line = glued[2] + glued[3]; }
    const m = /^(\s*)(`{3,}|~{3,})([\w+#.-]*)[ \t]*(.*)$/.exec(line);
    if (m && !(m[4] && /`{3,}\s*$/.test(m[4]))) { // an opening fence (not a one-line ```code```)
      if (out.length && out[out.length - 1].trim() !== '') out.push('');
      out.push('```' + m[3]); open = { indent: m[1].length, ch: m[2][0] }; if (m[4]) out.push(m[4]); continue;
    }
    out.push(line);
  }
  if (open) out.push('```');
  return out.join('\n');
}
module.exports = { fixFences };
