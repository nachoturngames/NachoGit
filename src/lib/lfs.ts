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

/**
 * The pattern to suggest for storing `file` with Git LFS: every file with its
 * extension (`*.psd`), or the file itself when it has none.
 */
export function suggestedPattern(file: string): string {
  const name = file.split("/").pop() ?? file;
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? `*${name.slice(dot)}` : file;
}

/** Whether `.gitattributes` already stores `file` with LFS, by a pattern git-lfs writes: `*.ext`, or the path itself. */
export function trackedBy(patterns: string[], file: string): string | undefined {
  const name = file.split("/").pop() ?? file;
  return patterns.find((p) => p === file || (p.startsWith("*.") && !p.includes("/") && name.endsWith(p.slice(1))));
}
