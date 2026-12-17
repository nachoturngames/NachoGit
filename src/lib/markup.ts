/** Tags that start a line of their own. */
const BLOCK = /^(?:br|p|div|details|summary|dl|dt|dd|ul|ol|table|tr|blockquote|pre|hr|h[1-6])$/i;

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": " ",
};

/**
 * A description or comment as plain text: without Markdown's and HTML's
 * markup, or the notes that templates hide in HTML comments. Code stays as it
 * was written.
 *
 * Anyone can write one, so this mustn't get slow on thousands of tags or
 * brackets that never end: no pattern here looks past the next one.
 */
export function plainText(body: string): string {
  // Set aside, so that what looks like markup in it stays.
  const code: string[] = [];
  const keep = (text: string) => `\0${code.push(text) - 1}\0`;
  return withoutNotes(body.replace(/\0/g, "").replace(/\r\n/g, "\n"))
    .replace(/```[^\n`]*\n([\s\S]*?)(?:```|$)/g, (_, text: string) => keep(text.trimEnd()))
    .replace(/`([^`\n]+)`/g, (_, text: string) => keep(text))
    .split("\n")
    .map(plainLine)
    .join("\n")
    .replace(/!\[([^[\]]*)\]\([^()\s]*\)/g, (_, alt: string) => image(alt))
    .replace(/\[([^[\]]*)\]\((?:<[^<>\n]*>|[^()\s]*)\)/g, "$1")
    .replace(/<(https?:[^<>\s]*)>/g, "$1")
    .replace(/<\/?([a-z][a-z0-9-]*)(?:\s[^<>]*)?\/?>/gi, (tag, name: string) => {
      if (/^img$/i.test(name)) return image(/\salt="([^"]*)"/i.exec(tag)?.[1] ?? "image");
      if (/^li$/i.test(name)) return tag.startsWith("</") ? "" : "\n- ";
      return BLOCK.test(name) ? "\n" : "";
    })
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity])
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\0(\d+)\0/g, (_, i: string) => code[Number(i)])
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function withoutNotes(body: string): string {
  let text = "";
  let at = 0;
  for (;;) {
    const start = body.indexOf("<!--", at);
    const end = start < 0 ? -1 : body.indexOf("-->", start + 4);
    if (end < 0) return text + body.slice(at);
    text += body.slice(at, start);
    at = end + 3;
  }
}

/** Takes the markup off that counts for a whole line: of a heading, an alert or a table's row. */
function plainLine(line: string): string {
  const row = line.trim();
  if (row.length > 1 && row.startsWith("|") && row.endsWith("|")) {
    // The line under a table's head.
    if (/^[|:\s-]+$/.test(row)) return "";
    return row
      .slice(1, -1)
      .replace(/<br\s*\/?>/gi, " ")
      .split("|")
      .map((cell) => cell.trim())
      .filter(Boolean)
      .join(" · ");
  }
  return line
    .replace(/^([\s>]*)#{1,6}\s+/, "$1")
    .replace(/^([\s>]*)\[!([A-Z])([A-Z]+)\]/, (_, before: string, first: string, rest: string) => {
      return before + first + rest.toLowerCase();
    });
}

/** What's left of a picture. One without a description is only there for looks. */
function image(alt: string): string {
  if (!alt.trim()) return "";
  return /^image$/i.test(alt.trim()) ? "(image)" : `(image: ${alt.trim()})`;
}

/** About as many characters as fit on a line of a side panel. */
const LINE = 60;

/**
 * The start of `text`, if it takes up many more than `lines` lines in a side
 * panel. Null if it's short enough to show all of it.
 */
export function startOf(text: string, lines: number): string | null {
  const kept: string[] = [];
  let left = lines;
  for (const line of text.split("\n")) {
    const takes = Math.max(1, Math.ceil(line.length / LINE));
    if (takes > left) {
      if (left > 0) {
        const cut = line.slice(0, left * LINE);
        const space = cut.lastIndexOf(" ");
        kept.push(space > 0 ? cut.slice(0, space) : cut);
      }
      const start = kept.join("\n").trimEnd();
      // Hiding a line or two isn't worth a click.
      return text.length - start.length > 2 * LINE || text.slice(start.length).split("\n").length > 3
        ? `${start.replace(/[\s.,:;>]+$/, "")}…`
        : null;
    }
    kept.push(line);
    left -= takes;
  }
  return null;
}
