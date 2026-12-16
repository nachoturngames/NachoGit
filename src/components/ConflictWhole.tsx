import { useEffect, useState } from "react";
import { conflictImages, logError } from "../api";
import { compose, initial, SIDES, sourceOf } from "../lib/conflict";
import { inSentence, type SideNames } from "../lib/conflictSides";
import { relativeTime } from "../lib/format";
import { imageType } from "../lib/images";
import { formatSize } from "../lib/lfs";
import type { ConflictFile, ConflictSide, ConflictVersion, ImageVersion } from "../types";
import { Badge } from "./ConflictMerge";

interface Props {
  repoPath: string;
  data: ConflictFile;
  names: SideNames;
  chosen: ConflictSide | null;
  onChoose: (side: ConflictSide) => void;
  /** Stages the file as it is. Left out once it isn't in conflict. */
  onMarkResolved?: () => void;
  /** Another git operation is running. */
  busy: boolean;
}

/** Lines shown of a file that's kept or deleted whole. */
const PREVIEW = 2000;

/** Chooses one side's version of a file whole, when its lines can't be mixed or one side doesn't have it. */
export function ConflictWhole({ repoPath, data, names, chosen, onChoose, onMarkResolved, busy }: Props) {
  const images = useImages(repoPath, data);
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
                <input type="radio" name="resolve-whole" checked={chosen === side} onChange={() => onChoose(side)} />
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
                <Facts has={has[side]} version={data.versions?.[side]} inBase={data.inBase} image={images?.[side]} />
              )}
            </label>
          ))}
        </div>
      )}
      {data.reason && onMarkResolved && !neither && (
        <div className="resolve-editor-way">
          <span className="muted">Or sort it out in your editor, then</span>
          <button className="resolve-btn" onClick={onMarkResolved} disabled={busy}>
            Mark resolved as it is
          </button>
        </div>
      )}
    </div>
  );
}

/** Each side's picture, if the file is an image. */
function useImages(repoPath: string, { path, regions }: ConflictFile): Record<ConflictSide, string | null> | null {
  const type = regions === null ? imageType(path) : null;
  const [images, setImages] = useState<Record<ConflictSide, string | null> | null>(null);
  useEffect(() => {
    if (!type) return;
    let current = true;
    const source = (image: ImageVersion | null) =>
      image?.state === "ready" ? `data:${type};base64,${image.data}` : null;
    conflictImages(repoPath, path)
      .then((sides) => current && setImages({ ours: source(sides.old), theirs: source(sides.new) }))
      // The sizes are there to choose by.
      .catch((e) => logError(`Couldn't read the images of ${path}: ${e}`));
    return () => {
      current = false;
    };
  }, [repoPath, path, type]);
  return images;
}

/** A version's picture if it's an image, its size, and the last commit that touched it. */
function Facts({
  has,
  version,
  inBase,
  image,
}: {
  has: boolean;
  version: ConflictVersion | undefined;
  inBase: boolean;
  image: string | null | undefined;
}) {
  const [broken, setBroken] = useState(false);
  const changed = version?.changed;
  const when = changed && `“${changed.summary}”, ${relativeTime(changed.time)}`;
  return (
    <div className="resolve-facts">
      {image && !broken && <img src={image} alt="" draggable={false} onError={() => setBroken(true)} />}
      <span className={image && !broken ? undefined : "resolve-big"}>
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
