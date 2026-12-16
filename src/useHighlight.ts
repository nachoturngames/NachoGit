import { useEffect, useRef, useState } from "react";
import { highlight, hunkTexts, lineKinds } from "./lib/highlight";
import type { Hunk } from "./types";

/** The kinds of each line of the hunks highlighted so far, by the hunk's id. */
export type HunkKinds = ReadonlyMap<string, (string | undefined)[]>;

const NONE: HunkKinds = new Map();

/** Highlights `hunks` of the file at `path`. They show plain until it's done. */
export function useHighlight(path: string, hunks: Hunk[] | undefined): HunkKinds {
  const [done, setDone] = useState<{ path: string; kinds: HunkKinds }>({ path, kinds: NONE });
  const doneRef = useRef(done);
  doneRef.current = done;

  useEffect(() => {
    if (!hunks) return;
    let current = true;
    // An id stands for a hunk's content, so hunks still there after some were staged keep their colors.
    const known = doneRef.current.path === path ? doneRef.current.kinds : NONE;
    const missing = hunks.filter((h) => !known.has(h.id));
    if (missing.length === 0) return;
    void highlight(path, missing.flatMap(hunkTexts)).then((found) => {
      if (!current) return;
      const kinds = new Map([...known].filter(([id]) => hunks.some((h) => h.id === id)));
      missing.forEach((h, i) => kinds.set(h.id, lineKinds(h, found[2 * i], found[2 * i + 1])));
      setDone({ path, kinds });
    });
    return () => {
      current = false;
    };
  }, [path, hunks]);

  return done.path === path ? done.kinds : NONE;
}
