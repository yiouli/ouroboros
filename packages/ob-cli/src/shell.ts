/** Reading a shell command the way the shell splits it: words, and the separators between commands. */

const SEPARATORS = new Set(["&&", "||", "|", ";", "&", "\n"]);

/** Shell-aware tokens with separators kept as their own tokens. Throws on an unclosed quote. */
export function tokenize(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  const push = () => { if (has) out.push(cur); cur = ""; has = false; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (c === "'" || c === '"') {
      const end = cmd.indexOf(c, i + 1);
      if (end < 0) throw new Error("unclosed quote");
      cur += cmd.slice(i + 1, end);
      has = true;
      i = end;
    } else if (c === "\\" && i + 1 < cmd.length) { cur += cmd[++i]; has = true; }
    else if (c === "\n" || c === ";") { push(); out.push(c); }
    else if (c === "&" || c === "|") { push(); const two = cmd[i + 1] === c; out.push(two ? c + c : c); if (two) i++; }
    else if (/\s/.test(c)) push();
    else { cur += c; has = true; }
  }
  push();
  return out;
}

export function* segments(tokens: string[]): Generator<string[]> {
  let cur: string[] = [];
  for (const t of tokens) { if (SEPARATORS.has(t)) { if (cur.length) yield cur; cur = []; } else cur.push(t); }
  if (cur.length) yield cur;
}
