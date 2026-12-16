/** Formats every platform's web view can draw, by file extension. */
const TYPES: Record<string, string> = {
  png: "image/png",
  apng: "image/apng",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

/** The media type of an image the app can show, going by its name; null for any other file. */
export function imageType(path: string): string | null {
  const ext = /[^\\/]\.([^.\\/]+)$/.exec(path)?.[1].toLowerCase();
  return (ext !== undefined && Object.entries(TYPES).find(([e]) => e === ext)?.[1]) || null;
}
