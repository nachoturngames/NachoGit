import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { IS_MAC } from "../lib/platform";
import { relativeTime, shortId } from "../lib/format";
import { ACTIONS, changed, initialRows, meldTargets, moveRow, problems, toTodo, type TodoRow } from "../lib/rebaseTodo";
import type { RebaseAction, RebasePlan, TodoItem } from "../types";
import { Icon } from "./Icon";
import { useModal } from "./useModal";

interface Props {
  plan: RebasePlan;
  /** Called with the todo list, oldest first, to start the rebase. */
  onStart: (todo: TodoItem[]) => void;
  onClose: () => void;
}

const KEYS = new Map(ACTIONS.map((a) => [a.key, a.action]));

/**
 * Edits the commits after one on the branch checked out: reorder them, and
 * pick, reword, squash, fix up or drop each. Newest at the top, as in the graph.
 */
export function RebaseEditor({ plan, onStart, onClose }: Props) {
  const [rows, setRows] = useState<TodoRow[]>(() => initialRows(plan.commits));
  const [selected, setSelected] = useState(0);
  const [dragging, setDragging] = useState<string | null>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  // Set when a row moves from the keyboard, so focus follows it.
  const followMove = useRef(false);

  useModal(backdropRef, formRef, false, onClose);
  useEffect(() => {
    (listRef.current?.children[0] as HTMLElement | undefined)?.focus();
  }, []);

  // Before the next key arrives, so a held Alt+↓ keeps moving the same row.
  useLayoutEffect(() => {
    if (!followMove.current) return;
    followMove.current = false;
    (listRef.current?.children[selected] as HTMLElement | undefined)?.focus();
  }, [rows, selected]);

  const targets = meldTargets(rows);
  const found = problems(rows);
  const ready = changed(rows, plan.commits) && !found.any;

  function focusRow(i: number) {
    setSelected(i);
    (listRef.current?.children[i] as HTMLElement | undefined)?.focus();
  }

  function setAction(i: number, action: RebaseAction) {
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, action } : r)));
  }

  function move(from: number, to: number) {
    if (to < 0 || to >= rows.length) return;
    followMove.current = true;
    setRows((rs) => moveRow(rs, from, to));
    setSelected(to);
  }

  function start() {
    if (!ready) return;
    onStart(toTodo(rows));
  }

  function onRowKeyDown(e: React.KeyboardEvent, i: number) {
    // Keys typed in the action list or a message are theirs.
    if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return;
    const key = e.key.toLowerCase();
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const to = i + (e.key === "ArrowUp" ? -1 : 1);
      if (e.altKey) move(i, to);
      else if (to >= 0 && to < rows.length) focusRow(to);
    } else if (!e.metaKey && !e.ctrlKey && !e.altKey && KEYS.has(key)) {
      e.preventDefault();
      setAction(i, KEYS.get(key)!);
    }
  }

  /** Drags a row by its grip, reordering as it passes the others. */
  function startDrag(e: React.PointerEvent, i: number) {
    if (e.button !== 0) return;
    e.preventDefault();
    const id = rows[i].commit.id;
    let at = i;
    setDragging(id);
    setSelected(i);
    const onMove = (ev: PointerEvent) => {
      const items = Array.from(listRef.current?.children ?? []);
      let to = items.findIndex((el) => {
        const r = el.getBoundingClientRect();
        return ev.clientY < r.top + r.height / 2;
      });
      if (to < 0) to = items.length - 1;
      else if (to > at) to -= 1;
      if (to !== at) {
        const from = at;
        at = to;
        setRows((rs) => moveRow(rs, from, to));
        setSelected(to);
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setDragging(null);
      (listRef.current?.children[at] as HTMLElement | undefined)?.focus();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  const count = plan.commits.length;
  return (
    <div
      ref={backdropRef}
      className="dialog-backdrop rebase-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        ref={formRef}
        className="dialog rebase-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`Edit commits on ${plan.branch}`}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          start();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (IS_MAC ? e.metaKey : e.ctrlKey)) {
            e.preventDefault();
            start();
          }
        }}
      >
        <h2>
          Edit commits on <code>{plan.branch}</code>
        </h2>
        <p className="dialog-message">
          Replays {count === 1 ? "this commit" : `these ${count} commits`} onto{" "}
          <code title={plan.base}>{shortId(plan.base)}</code> {plan.baseSummary}. Newest is at the top. Undo puts{" "}
          {plan.branch} back as it is now.
        </p>
        <ol ref={listRef} className="rebase-list" aria-label="Commits, newest first">
          {rows.map((row, i) => {
            const { commit, action } = row;
            const target = targets[i];
            const problem = found.rows[i];
            const into = target !== null ? rows[target].commit.summary : null;
            return (
              <li
                key={commit.id}
                className={`rebase-row action-${action}${dragging === commit.id ? " dragging" : ""}`}
                tabIndex={i === selected ? 0 : -1}
                aria-current={i === selected || undefined}
                aria-label={`${ACTIONS.find((a) => a.action === action)!.label} ${commit.summary}`}
                onFocus={(e) => e.target === e.currentTarget && setSelected(i)}
                onMouseDown={() => setSelected(i)}
                onKeyDown={(e) => onRowKeyDown(e, i)}
              >
                <div className="rebase-line">
                  <span className="rebase-grip" title="Drag to reorder" onPointerDown={(e) => startDrag(e, i)}>
                    <Icon name="grip" size={14} />
                  </span>
                  <select
                    className="rebase-action"
                    aria-label={`What to do with ${commit.summary}`}
                    value={action}
                    onChange={(e) => setAction(i, e.target.value as RebaseAction)}
                    title={ACTIONS.find((a) => a.action === action)!.hint}
                  >
                    {ACTIONS.map((a) => (
                      <option key={a.action} value={a.action}>
                        {a.label}
                      </option>
                    ))}
                  </select>
                  <span className="rebase-summary" title={commit.message}>
                    {commit.summary}
                  </span>
                  <span className="rebase-meta muted" title={`${commit.author}, ${commit.id}`}>
                    {commit.author} · {relativeTime(commit.time)} · <code>{shortId(commit.id)}</code>
                  </span>
                </div>
                {into !== null && (
                  <div className="rebase-note muted">
                    {action === "squash" ? "Melds into" : "Melds, without its message, into"} “{into}”
                  </div>
                )}
                {problem && (
                  <div className="rebase-note rebase-problem" role="alert">
                    {problem}
                  </div>
                )}
                {action === "reword" && (
                  <textarea
                    className="rebase-message"
                    aria-label={`New message for ${commit.summary}`}
                    value={row.message}
                    rows={Math.min(6, Math.max(2, row.message.split("\n").length))}
                    spellCheck
                    onChange={(e) => {
                      const message = e.target.value;
                      setRows((rs) => rs.map((r, j) => (j === i ? { ...r, message } : r)));
                    }}
                  />
                )}
              </li>
            );
          })}
        </ol>
        <p className="rebase-keys muted" aria-hidden>
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> select
          </span>
          <span>
            <kbd>{IS_MAC ? "⌥" : "Alt"}</kbd> <kbd>↑</kbd> <kbd>↓</kbd> move
          </span>
          <span>
            <kbd>P</kbd> <kbd>R</kbd> <kbd>S</kbd> <kbd>F</kbd> <kbd>D</kbd> pick, reword, squash, fixup, drop
          </span>
        </p>
        <div className="dialog-buttons">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="primary"
            disabled={!ready}
            title={found.any ? "Fix the commits marked first" : ready ? undefined : "Nothing is changed yet"}
          >
            Start rebase
          </button>
        </div>
      </form>
    </div>
  );
}
