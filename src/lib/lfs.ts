/** A size in bytes as people read it: "340 bytes", "12.3 MB". */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes / 1024;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit++;
  }
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[unit]}`;
}

/** `text` with glob characters escaped, so a pattern matches it and nothing else. */
function escapeGlob(text: string): string {
  return text.replace(/[\\[\]*?]/g, "\\$&");
}

/** What a pattern without glob characters matches, unescaped; null if it has any. */
function literal(pattern: string): string | null {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") out += pattern[++i] ?? "";
    else if ("[]*?".includes(c)) return null;
    else out += c;
  }
  return out;
}

/**
 * The pattern to suggest for storing `file` with Git LFS: every file with its
 * extension (`*.psd`), or the file itself when it has none, with glob
 * characters escaped so `[draft]` doesn't mean "d, r, a, f or t".
 */
export function suggestedPattern(file: string): string {
  const name = file.split("/").pop() ?? file;
  const dot = name.lastIndexOf(".");
  const ext = name.slice(dot);
  // An extension with glob characters of its own gets the file's name instead.
  return dot > 0 && dot < name.length - 1 && literal(ext) === ext ? `*${ext}` : escapeGlob(file);
}

/** Whether `.gitattributes` already stores `file` with LFS, by a pattern git-lfs writes: `*.ext`, or the path itself. */
export function trackedBy(patterns: string[], file: string): string | undefined {
  const name = file.split("/").pop() ?? file;
  return patterns.find((p) => {
    if (p.startsWith("*.")) {
      const ext = literal(p.slice(1));
      return ext !== null && !ext.includes("/") && name.endsWith(ext);
    }
    return literal(p) === file;
  });
}
