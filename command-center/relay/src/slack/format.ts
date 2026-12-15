/**
 * Turns Slack mrkdwn into plain text for Claude: the bot's mention is stripped, other mentions keep
 * their label (or the user id), links are unwrapped and HTML entities decoded.
 */
export function slackToPlain(text: string, botUserId: string): string {
  let out = text.replace(new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`, "g"), "");
  out = out.replace(/<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, label?: string) => `@${label || id}`);

  out = out
    .replace(/<#[CG][A-Z0-9]+\|([^>]*)>/g, "#$1")
    .replace(/<#([CG][A-Z0-9]+)>/g, "#$1")
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<!subteam\^[A-Z0-9]+\|([^>]*)>/g, "$1")
    .replace(/<!date\^[0-9]+\^[^|>]*\|([^>]*)>/g, "$1")
    .replace(/<mailto:([^|>]+)(?:\|[^>]*)?>/g, "$1")
    .replace(/<((?:https?|ftp):[^|>]+)\|([^>]+)>/g, (_m, url: string, label: string) => (label === url ? url : `${label} (${url})`))
    .replace(/<((?:https?|ftp):[^>]+)>/g, "$1");

  out = out.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return out.replace(/^[ \t]+/, "").trim();
}

/** Slack mrkdwn escaping for text we post. */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Converts the Markdown Claude writes into Slack mrkdwn: bold, headings, links, and strike.
 * Code blocks and inline code pass through unchanged (Slack uses the same backticks).
 */
export function markdownToMrkdwn(md: string): string {
  // Bold or italic wrapped around inline code (**`x`**) would otherwise be split from its closing marker.
  md = md.replace(/\*\*(`[^`\n]+`)\*\*/g, "*$1*").replace(/__(`[^`\n]+`)__/g, "*$1*");
  const parts = md.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part; // code
      // A backslash-escaped character (escapeMarkdown) is kept out of the conversions, then shown as itself.
      const escaped: string[] = [];
      const held = part.replace(/\\([\\`*_~[\]<>|#])/g, (_m, c: string) => `\u0000${escaped.push(c) - 1}\u0000`);
      return escapeMrkdwn(held)
        .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
        .replace(/\*\*(.+?)\*\*/g, "*$1*")
        .replace(/__(.+?)__/g, "*$1*")
        .replace(/~~(.+?)~~/g, "~$1~")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "<$2|$1>")
        .replace(/^(\s*)[-*]\s+/gm, "$1• ")
        .replace(/^&gt;( |$)/gm, ">$1")
        .replace(/\u0000(\d+)\u0000/g, (_m, n: string) => escapeMrkdwn(escaped[Number(n)] ?? ""));
    })
    .join("");
}

/** Whether message id (a Slack ts) `a` is later than `b`, compared as seconds and then the digits after the point. */
export const compareTs = (a: string, b: string): number => {
  const [as = "0", af = ""] = a.split(".");
  const [bs = "0", bf = ""] = b.split(".");
  return Number(as) - Number(bs) || Number(af.padEnd(6, "0")) - Number(bf.padEnd(6, "0"));
};

/** A time in milliseconds as a Slack ts. */
export const tsOf = (ms: number): string => `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1000).padStart(6, "0")}`;
