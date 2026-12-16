import { useEffect, useRef, useSyncExternalStore } from "react";
import { CI_LABEL, type CiFeed } from "../lib/ci";
import { Icon } from "./Icon";

/**
 * How CI went on a commit: passed, running or failed. Shows nothing for a
 * commit without CI. Asks about the commit for as long as it's there, or with
 * `scrolls`, for a list that renders rows out of sight too, while it can be seen.
 */
export function CiMark({ ci, id, scrolls = false }: { ci: CiFeed; id: string; scrolls?: boolean }) {
  const state = useSyncExternalStore(ci.subscribe, () => ci.state(id));
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!scrolls) return ci.want(id);
    const el = ref.current;
    if (!el) return;
    let unwant: (() => void) | undefined;
    const stop = onSeen(el, (seen) => {
      unwant?.();
      unwant = seen ? ci.want(id) : undefined;
    });
    return () => {
      stop();
      unwant?.();
    };
  }, [ci, id, scrolls]);

  const shown = state === "passed" || state === "pending" || state === "failed" ? state : null;
  return (
    <span ref={ref} className="ci-slot">
      {shown && (
        <span className={`ci-mark ${shown}`} role="img" aria-label={CI_LABEL[shown]} title={CI_LABEL[shown]}>
          {shown !== "pending" && <Icon name={shown === "passed" ? "check" : "cross"} size={12} strokeWidth={3} />}
        </span>
      )}
    </span>
  );
}

// One observer for all of them: a sidebar can list thousands of branches.
const watched = new WeakMap<Element, (seen: boolean) => void>();
let observer: IntersectionObserver | undefined;

/** Calls `onChange` when `el` comes into view or goes out of it. Returns a function that stops. */
function onSeen(el: Element, onChange: (seen: boolean) => void): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {};
  const shared = (observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries) watched.get(entry.target)?.(entry.isIntersecting);
  }));
  watched.set(el, onChange);
  shared.observe(el);
  return () => {
    watched.delete(el);
    shared.unobserve(el);
  };
}
