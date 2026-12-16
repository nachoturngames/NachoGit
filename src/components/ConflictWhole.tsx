import { compose, initial, SIDES, sourceOf } from "../lib/conflict";
import { inSentence, type SideNames } from "../lib/conflictSides";
import { relativeTime } from "../lib/format";
import { formatSize } from "../lib/lfs";
import type { ConflictFile, ConflictSide, ConflictVersion } from "../types";
import { Badge } from "./ConflictMerge";

interface Props {
  data: ConflictFile;
  names: SideNames;
  chosen: ConflictSide | null;
  onChoose: (side: ConflictSide) => void;
  /** Stages the file as it is. Left out once it isn't in conflict. */
  onMarkResolved?: () => void;
  disabled: boolean;
}

/** Lines shown of a file that's kept or deleted whole. */
const PREVIEW = 2000;

/** Chooses one side's version of a file whole, when its lines can't be mixed or one side doesn't have it. */
export function ConflictWhole({ data, names, chosen, onChoose, onMarkResolved, disabled }: Props) {
  const has = { ours: data.inOurs, theirs: data.inTheirs };
  const name = (side: ConflictSide) => <strong className={`resolve-name ${side}`}>{inSentence(names[side])}</strong>;
  const both = has.ours && has.theirs;
  const neither = !has.ours && !has.theirs;
  const keeps: ConflictSide = has.ours ? "ours" : "theirs";
  const lacks: ConflictSide = has.ours ? "theirs" : "ours";

  return (
    <div className="resolve-whole">
      <p>
        {data.submodule ? (
          data.reason
        ) : both ? (
          <>{data.reason} Choose the version to keep.</>
        ) : neither ? (
          "Both sides renamed or deleted this file, so it goes."
        ) : data.inBase ? (
          <>
            {name(lacks)} deleted this file, and {name(keeps)} changed it. Choose whether it stays.
          </>
        ) : (
          <>Only {name(keeps)} has this file under this name. Choose whether it stays.</>
        )}
      </p>
      {!data.submodule && (
        <div className="resolve-cards" role="radiogroup" aria-label="Version to keep">
          {(neither ? (["ours"] as const) : SIDES).map((side) => (
            <label key={side} className={`resolve-card ${side}${chosen === side ? " on" : ""}`}>
              <header>
                <input
                  type="radio"
                  name="resolve-whole"
                  checked={chosen === side}
                  onChange={() => onChoose(side)}
                  disabled={disabled}
                />
                {!neither && (
                  <>
                    <Badge side={side} />
                    <strong className="resolve-cut">{names[side].name}</strong>
                  </>
                )}
                <span className="resolve-verb">
                  {both ? "Take this version" : has[side] ? "Keep the file" : "Delete the file"}
                </span>
              </header>
              {has[side] && !both && data.regions ? (
                <Preview data={data} side={side} />
              ) : (
                <Facts has={has[side]} version={data.versions?.[side]} inBase={data.inBase} />
              )}
            </label>
          ))}
        </div>
      )}
      {data.reason && onMarkResolved && !neither && (
        <div className="resolve-editor-way">
          <span className="muted">Or sort it out in your editor, then</span>
          <button className="resolve-btn" onClick={onMarkResolved} disabled={disabled}>
            Mark resolved as it is
          </button>
        </div>
      )}
    </div>
  );
}

/** A version's size and the last commit that touched it. */
function Facts({ has, version, inBase }: { has: boolean; version: ConflictVersion | undefined; inBase: boolean }) {
  const changed = version?.changed;
  const when = changed && `“${changed.summary}”, ${relativeTime(changed.time)}`;
  return (
    <div className="resolve-facts">
      <span className="resolve-big">
        {has ? (version?.size != null ? formatSize(version.size) : "This version") : inBase ? "Deleted" : "No file"}
      </span>
      {when && (
        <span className="muted">
          {has ? "Last changed in" : "in"} {when}
        </span>
      )}
    </div>
  );
}

/** The surviving file's lines, with what that side changed marked. */
function Preview({ data, side }: { data: ConflictFile; side: ConflictSide }) {
  const regions = data.regions ?? [];
  const lines = regions.flatMap((r) => {
    const own = r.kind === "merged" && sourceOf(r) === side;
    return (r.kind === "conflict" ? r[side] : r.lines).map((text) => ({ text, own }));
  });
  // Kept as it is in the folder, which an editor may have changed.
  const edited =
    compose(data, initial(regions)) !== null && regions.some((r) => r.kind === "merged" && sourceOf(r) === "typed");
  return (
    <>
      <div className="resolve-code resolve-preview">
        <div className="resolve-preview-lines">
          {lines.slice(0, PREVIEW).map(({ text, own }, i) => (
            <div key={i} className={own ? "own" : undefined}>
              <i>{i + 1}</i>
              <span>{text}</span>
            </div>
          ))}
        </div>
      </div>
      <footer className="muted">
        {edited
          ? "Includes the edits made to it since, outside this view."
          : lines.some((l) => l.own)
            ? "The marked lines are what this side changed."
            : "As it is in your folder."}
        {lines.length > PREVIEW && ` Showing the first ${PREVIEW.toLocaleString()} lines.`}
      </footer>
    </>
  );
}
