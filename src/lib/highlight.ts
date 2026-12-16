import type { Hunk } from "../types";
import { languageOf } from "./languages";

/** Longer texts are left plain; a diff is cut off before it gets near this. */
const MAX_CHARS = 2_000_000;

type Answer = (kinds: (string | null)[] | null) => void;

let worker: Worker | null | undefined;
let nextId = 1;
const waiting = new Map<number, Answer>();

/** Gives up on the worker: everything stays plain from here on. */
function giveUp() {
  worker?.terminate();
  worker = null;
  waiting.forEach((answer) => answer(null));
  waiting.clear();
}

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  if (typeof Worker === "undefined") return (worker = null);
  try {
    worker = new Worker(new URL("../highlight.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return (worker = null);
  }
  worker.onmessage = (e: MessageEvent<{ id: number; kinds: (string | null)[] | null; error?: string }>) => {
    const { id, kinds, error } = e.data;
    if (error) console.error(`Couldn't highlight: ${error}`);
    waiting.get(id)?.(kinds);
    waiting.delete(id);
  };
  worker.onerror = giveUp;
  return worker;
}

/**
 * Highlights `texts` as the language of the file at `path`, off the main
 * thread. Each result is as long as its text, with a letter for what each
 * character is part of (see `Code`); null stands for plain text.
 */
export function highlight(path: string, texts: string[]): Promise<(string | null)[]> {
  const plain = texts.map(() => null);
  const language = languageOf(path);
  const size = texts.reduce((sum, t) => sum + t.length, 0);
  const to = language && size > 0 && size <= MAX_CHARS ? getWorker() : null;
  if (!to) return Promise.resolve(plain);
  return new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, (kinds) => resolve(kinds ?? plain));
    to.postMessage({ id, language, texts });
  });
}

/** A hunk's text before and after, each of which reads as code where the lines mixed don't. */
export function hunkTexts(hunk: Hunk): [before: string, after: string] {
  const text = (skip: string) =>
    hunk.lines
      .filter((l) => l.kind !== skip)
      .map((l) => l.text)
      .join("\n");
  return [text("add"), text("del")];
}

/** Puts the kinds of both of `hunkTexts` back together, one for each of the hunk's lines. */
export function lineKinds(hunk: Hunk, before: string | null, after: string | null): (string | undefined)[] {
  const old = before?.split("\n");
  const now = after?.split("\n");
  let o = 0;
  let n = 0;
  return hunk.lines.map((l) => {
    const was = l.kind === "add" ? undefined : old?.[o++];
    const is = l.kind === "del" ? undefined : now?.[n++];
    return is ?? was;
  });
}
