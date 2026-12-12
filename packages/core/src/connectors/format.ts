/** Markdown dialect conversions for chat platforms. Conservative: code is never touched. */

const RE_CODE_SPLIT = /(```[\s\S]*?```|`[^`\n]+`)/g;
const RE_HEADING = /^#{1,6}\s+(.+)$/gm;
const RE_BOLD = /\*\*(.+?)\*\*/g;
const RE_BOLD_UNDER = /__(.+?)__/g;
const RE_ITALIC = /(^|[^*])\*([^*\n]+)\*/g;
const RE_STRIKE = /~~(.+?)~~/g;
const RE_IMAGE = /!\[([^\]]*)\]\(([^)]+)\)/g;
const RE_LINK = /\[([^\]]+)\]\(([^)]+)\)/g;
const RE_TG_LINK = /\[([^\]]+)\]\((https?:[^)\s]+)\)/g;
const RE_BULLET = /^(\s*)[-*]\s+/gm;
const RE_SLACK_FENCE_LANG = /```[a-zA-Z0-9_-]+\n/g;
const RE_FENCE_OPEN = /^```[^\n]*\n?/;
const RE_FENCE_CLOSE = /```$/;
const RE_LEADING_WS = /^\s+/;

const SLACK_HTML: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
const TG_HTML: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const escapeSlack = (s: string) => s.replace(/[&<>]/g, (c) => SLACK_HTML[c]!);
const escapeTg = (s: string) => s.replace(/[&<>"]/g, (c) => TG_HTML[c]!);

function mapOutsideCode(markdown: string, transform: (text: string) => string): string {
  return markdown
    .split(RE_CODE_SPLIT)
    .map((part, index) => (index % 2 === 1 ? part : transform(part)))
    .join("");
}

/** GitHub-flavored markdown to Slack mrkdwn. */
export function toSlack(markdown: string): string {
  return mapOutsideCode(markdown, (text) =>
    escapeSlack(text)
      .replace(RE_HEADING, "*$1*")
      .replace(RE_BOLD, "*$1*")
      .replace(RE_BOLD_UNDER, "*$1*")
      .replace(RE_STRIKE, "~$1~")
      .replace(RE_IMAGE, "<$2|$1>")
      .replace(RE_LINK, "<$2|$1>")
      .replace(RE_BULLET, "$1• "),
  ).replace(RE_SLACK_FENCE_LANG, "```\n");
}

/** Markdown to the HTML subset Telegram accepts. */
export function toTelegramHtml(markdown: string): string {
  return markdown
    .split(RE_CODE_SPLIT)
    .map((part, index) => {
      if (index % 2 === 1) {
        if (part.startsWith("```")) {
          const body = part.replace(RE_FENCE_OPEN, "").replace(RE_FENCE_CLOSE, "");
          return `<pre>${escapeTg(body)}</pre>`;
        }
        return `<code>${escapeTg(part.slice(1, -1))}</code>`;
      }
      return escapeTg(part)
        .replace(RE_HEADING, "<b>$1</b>")
        .replace(RE_BOLD, "<b>$1</b>")
        .replace(RE_ITALIC, "$1<i>$2</i>")
        .replace(RE_STRIKE, "<s>$1</s>")
        .replace(RE_TG_LINK, '<a href="$2">$1</a>')
        .replace(RE_BULLET, "$1• ");
    })
    .join("");
}

function hasUnclosedFence(text: string): boolean {
  let odd = false;
  for (let i = text.indexOf("```"); i !== -1; i = text.indexOf("```", i + 3)) odd = !odd;
  return odd;
}

/** Split text into platform-sized chunks, preferring paragraph and line breaks, never splitting inside a code fence when avoidable. */
export function chunk(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max);
    if (cut <= 0) cut = max;
    let head = rest.slice(0, cut);
    rest = rest.slice(cut).replace(RE_LEADING_WS, "");
    // Close an open code fence and reopen it in the next chunk.
    if (max > 8 && hasUnclosedFence(head)) {
      head += "\n```";
      rest = "```\n" + rest;
    }
    chunks.push(head);
  }
  if (rest) chunks.push(rest);
  return chunks;
}
