import { useEffect, useId, useMemo, useRef, useState } from "react";
import { trackedFiles } from "../api";
import { buildCommands, searchPalette, type CommandContext, type PaletteItem, type PaletteKind } from "../lib/palette";
import { IS_MAC } from "../lib/platform";
import type { CommitRow } from "../types";
import { useModal } from "./useModal";

const HEADINGS: Record<PaletteKind, string> = {
  command: "Commands",
  branch: "Branches",
  file: "Files",
  commit: "Commits",
};

interface Props {
  /** The repository whose files to list, if one is open. */
  repoPath: string | null;
  /** What the commands can see and do. */
  context: CommandContext;
  commits: CommitRow[];
  onCommit: (id: string) => void;
  onFile: (file: string, blame: boolean) => void;
  /** Closes the palette and runs `run`, if given, once it's gone. */
  onClose: (run?: () => void) => void;
}

/** The label with the characters the query matched in bold. */
function Highlighted({ text, positions }: { text: string; positions: number[] | undefined }) {
  if (!positions?.length) return <>{text}</>;
  const marked = new Set(positions);
  const parts: React.ReactNode[] = [];
  let run = "";
  let inMatch = false;
  const flush = (key: number) => {
    if (run) parts.push(inMatch ? <mark key={key}>{run}</mark> : run);
    run = "";
  };
  for (let i = 0; i < text.length; i++) {
    const m = marked.has(i);
    if (m !== inMatch) {
      flush(i);
      inMatch = m;
    }
    run += text[i];
  }
  flush(text.length);
  return <>{parts}</>;
}

/**
 * Finds and runs a command, checks out a branch, opens a file's history or
 * goes to a commit, all by typing. ⌘K (Ctrl+K elsewhere) opens it.
 */
export function CommandPalette(props: Props) {
  const { repoPath, onClose } = props;
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [filesCut, setFilesCut] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  // Bumped to ask git for the files again after an error.
  const [filesTry, setFilesTry] = useState(0);
  const [selected, setSelected] = useState(0);
  const backdropRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  useModal(backdropRef, boxRef, false, onClose);
  useEffect(() => inputRef.current?.focus(), []);

  // Files come from git each time the palette opens; it's quick.
  useEffect(() => {
    if (!repoPath) return;
    let current = true;
    setFilesError(null);
    trackedFiles(repoPath)
      .then((t) => {
        if (!current) return;
        setFiles(t.files);
        setFilesCut(t.truncated);
      })
      .catch((e) => current && setFilesError(String(e)));
    return () => {
      current = false;
    };
  }, [repoPath, filesTry]);

  // Not deferred: Enter must run what's listed for the query as typed.
  const { context, commits, onCommit, onFile } = props;
  const commands = useMemo(() => buildCommands(context), [context]);
  const items = useMemo(
    () => searchPalette({ commands, commits, files, onCommit, onFile }, query),
    [commands, commits, files, onCommit, onFile, query],
  );

  const current = Math.min(selected, items.length - 1);
  const item: PaletteItem | undefined = items[current];

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [current, items]);

  function choose(chosen: PaletteItem | undefined, blame = false) {
    if (!chosen || chosen.disabled) return;
    if (chosen.kind === "file" && blame) onClose(() => onFile(chosen.label, true));
    else onClose(chosen.run);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    // Keys that pick or confirm text in an input method (as for Japanese) are its own.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const mod = IS_MAC ? e.metaKey : e.ctrlKey;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length === 0) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setSelected((current + step + items.length) % items.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(item, e.shiftKey);
    } else if (mod && e.key.toLowerCase() === "k") {
      // The shortcut that opened it closes it.
      e.preventDefault();
      onClose();
    }
  }

  return (
    <div
      ref={backdropRef}
      className="dialog-backdrop palette-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={boxRef} className="palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <input
          ref={inputRef}
          className="palette-input"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={item ? `${listId}-${current}` : undefined}
          aria-autocomplete="list"
          aria-label="Command, branch, file or commit"
          placeholder={repoPath ? "Type a command, branch, file or commit" : "Type a command"}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSelected(0);
          }}
          onKeyDown={onKeyDown}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        <ul ref={listRef} id={listId} className="palette-list" role="listbox" aria-label="Results">
          {items.map((it, i) => (
            <PaletteRow
              key={it.key}
              id={`${listId}-${i}`}
              item={it}
              heading={i === 0 || items[i - 1].kind !== it.kind ? HEADINGS[it.kind] : null}
              selected={i === current}
              onHover={() => setSelected(i)}
              onChoose={(blame) => choose(it, blame)}
            />
          ))}
          {items.length === 0 && <li className="palette-empty muted">Nothing matches.</li>}
          {query.trim() && filesError && (
            <li className="palette-note" role="presentation">
              <span>Couldn't list the files: {filesError}</span>
              <button
                className="link"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setFilesTry((n) => n + 1)}
              >
                Retry
              </button>
            </li>
          )}
          {query.trim() && filesCut && (
            <li className="palette-note muted" role="presentation">
              Only the first {files.length.toLocaleString()} files are searched.
            </li>
          )}
        </ul>
        <div className="palette-hints muted" aria-hidden>
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> move
          </span>
          {item?.kind === "file" ? (
            <>
              <span>
                <kbd>↵</kbd> history
              </span>
              <span>
                <kbd>⇧↵</kbd> blame
              </span>
            </>
          ) : (
            <span>
              <kbd>↵</kbd> run
            </span>
          )}
          <span>
            <kbd>Esc</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}

function PaletteRow(props: {
  id: string;
  item: PaletteItem;
  heading: string | null;
  selected: boolean;
  onHover: () => void;
  onChoose: (blame: boolean) => void;
}) {
  const { item } = props;
  return (
    <>
      {props.heading && (
        <li className="palette-heading" role="presentation">
          {props.heading}
        </li>
      )}
      <li
        id={props.id}
        role="option"
        aria-selected={props.selected}
        aria-disabled={item.disabled ? true : undefined}
        className={`palette-item${item.disabled ? " disabled" : ""}`}
        title={item.disabled}
        onMouseMove={props.onHover}
        // Keeps focus in the field.
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => props.onChoose(e.shiftKey)}
      >
        <span className={`palette-label${item.kind === "file" ? " palette-path" : ""}`}>
          <Highlighted text={item.label} positions={item.positions} />
        </span>
        {(item.disabled ?? item.detail) && <span className="palette-detail">{item.disabled ?? item.detail}</span>}
      </li>
    </>
  );
}
