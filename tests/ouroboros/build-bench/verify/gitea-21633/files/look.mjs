// Runs in the page: how each text or picture inside the rendered diff looks.
/**
 * For each visible place `what` is found under `root`: its tags, and every mark a reader could see on it or on what holds
 * it: a background, a border, a line through or under it, a colour, a sign or a label beside it.
 * `what` is a word, or a CSS selector when it starts with "css:". `code` leaves text colours out, which highlighting sets.
 */
export function look(root, { what, code }) {
  const at = [];
  if (what.startsWith("css:")) at.push(...root.querySelectorAll(what.slice(4)));
  else {
    const walk = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n; (n = walk.nextNode());) if (n.data.includes(what)) at.push(n.parentElement);
  }
  const seen = (c) => c && c !== "transparent" && !/, 0\)$|\/ 0\)$/.test(c);
  return at.filter((e) => e.checkVisibility({ visibilityProperty: true })).map((el) => {
    const marks = new Set(), tags = [];
    for (let e = el; e; e = e === root ? null : e.parentElement) {
      tags.push(e.localName);
      const s = getComputedStyle(e);
      if (["ins", "del", "s", "mark"].includes(e.localName)) marks.add(`<${e.localName}>`);
      if (seen(s.backgroundColor)) marks.add(`background ${s.backgroundColor}`);
      if (s.backgroundImage !== "none") marks.add(`background ${s.backgroundImage}`);
      if (s.textDecorationLine !== "none") marks.add(`${s.textDecorationLine} ${s.textDecorationStyle}`);
      for (const side of ["Top", "Right", "Bottom", "Left"]) if (parseFloat(s[`border${side}Width`]) && s[`border${side}Style`] !== "none" && seen(s[`border${side}Color`])) marks.add(`border ${side} ${s[`border${side}Color`]}`);
      if (s.outlineStyle !== "none" && parseFloat(s.outlineWidth)) marks.add(`outline ${s.outlineColor}`);
      if (s.boxShadow !== "none") marks.add(`shadow ${s.boxShadow}`);
      if (s.opacity !== "1") marks.add(`opacity ${s.opacity}`);
      if (!code && e === el) marks.add(`color ${s.color}`);
      for (const p of ["::before", "::after"]) {
        const q = getComputedStyle(e, p);
        if (q.content !== "none" && q.content !== "normal") marks.add(`${p} ${q.content} ${q.color} ${q.backgroundColor}`);
      }
      for (const near of [e.previousElementSibling, e.nextElementSibling]) {
        const t = near?.textContent.trim() ?? "";
        if (e !== root && /^([+\-−–]|added|removed|deleted|old|new|before|after)$/i.test(t)) marks.add(`beside ${t}`);
      }
    }
    return { tags, marks: [...marks] };
  });
}
