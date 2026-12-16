import { highlightTexts } from "./lib/highlighter";

/** Answers `lib/highlight.ts`, one message for each it gets. */
self.onmessage = async (e: MessageEvent<{ id: number; language: string; texts: string[] }>) => {
  const { id, language, texts } = e.data;
  try {
    self.postMessage({ id, kinds: await highlightTexts(language, texts) });
  } catch (error) {
    self.postMessage({ id, kinds: null, error: String(error) });
  }
};
