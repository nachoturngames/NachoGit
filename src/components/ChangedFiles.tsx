import { useState } from "react";
import type { FileChange, FileStatus } from "../types";

const STATUS_LETTER: Record<FileStatus, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  copied: "C",
};

/** Rows shown before asking for more. */
const ROWS_PER_PAGE = 500;

interface Props {
  files: FileChange[];
  /** Path of the file open in the diff view, to highlight it. */
  openPath: string | null;
  onOpen: (file: FileChange) => void;
  onMenu?: (e: React.MouseEvent, file: FileChange) => void;
}

/** The files a commit, or a comparison, changed. */
export function ChangedFiles({ files, openPath, onOpen, onMenu }: Props) {
  const [shown, setShown] = useState(ROWS_PER_PAGE);
  const hidden = files.length - shown;
  return (
    <ul className="file-list changed-files">
      {files.slice(0, shown).map((f) => {
        const slash = f.path.lastIndexOf("/");
        return (
          <li
            key={f.path}
            className={`file-row${f.path === openPath ? " active" : ""}`}
            onClick={() => onOpen(f)}
            onContextMenu={onMenu && ((e) => onMenu(e, f))}
            title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
          >
            <span className={`file-status ${f.status}`}>{STATUS_LETTER[f.status]}</span>
            <span className="changed-file">
              <span className="changed-name">{f.path.slice(slash + 1)}</span>
              {slash > 0 && (
                // Cut off at the start when it's long: the last folders tell the most.
                <span className="changed-dir">
                  <bdi>{f.path.slice(0, slash)}</bdi>
                </span>
              )}
            </span>
          </li>
        );
      })}
      {hidden > 0 && (
        <li className="file-list-more">
          <button className="link" onClick={() => setShown((n) => n + ROWS_PER_PAGE)}>
            Show {Math.min(hidden, ROWS_PER_PAGE)} more of {hidden}
          </button>
        </li>
      )}
    </ul>
  );
}
