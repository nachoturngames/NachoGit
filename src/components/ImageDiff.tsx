import { useEffect, useState } from "react";
import { diffImages } from "../api";
import { imageType } from "../lib/images";
import { formatSize } from "../lib/lfs";
import type { DiffTarget, FileDiff, ImageVersion, ImageVersions } from "../types";

interface Props {
  repoPath: string;
  target: DiffTarget;
  /** The file's diff, and the version of the files: the images are read again when either changes. */
  diff: FileDiff;
  filesVersion: number;
}

/** An image before and after the change. */
export function ImageDiff({ repoPath, target, diff, filesVersion }: Props) {
  const [images, setImages] = useState<ImageVersions | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    // What's there stays until the new ones have been read.
    diffImages(repoPath, target)
      .then((next) => {
        if (!current) return;
        setError(null);
        setImages((shown) => (JSON.stringify(shown) === JSON.stringify(next) ? shown : next));
      })
      .catch((e) => current && setError(String(e)));
    return () => {
      current = false;
    };
  }, [repoPath, target, diff, filesVersion]);

  if (error) return <p className="diff-message error">Couldn't read the image: {error}</p>;
  if (!images) return <p className="diff-message muted">Loading the image…</p>;
  const { old, new: next } = images;
  const both = old !== null && next !== null;
  return (
    <div className="image-diff">
      {old && <Side label={both ? "Before" : "Deleted"} image={old} path={target.oldFile ?? target.file} />}
      {next && <Side label={both ? "After" : "Added"} image={next} path={target.file} />}
    </div>
  );
}

function Side({ label, image, path }: { label: string; image: ImageVersion; path: string }) {
  // What the web view made of an image, which counts only while that's the one shown.
  const [drawn, setDrawn] = useState<{ data: string; shape: string | null; broken: boolean } | null>(null);
  const data = image.state === "ready" ? image.data : null;
  const { shape = null, broken = false } = drawn && drawn.data === data ? drawn : {};

  return (
    <figure>
      <figcaption>
        <strong>{label}</strong>
        <span className="muted">
          {shape && `${shape}, `}
          {formatSize(image.size)}
        </span>
      </figcaption>
      {data !== null && !broken ? (
        <img
          src={`data:${imageType(path) ?? "image/png"};base64,${data}`}
          alt={`${label}: ${path}`}
          draggable={false}
          onLoad={(e) => {
            const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
            // An SVG may have no size of its own.
            if (w > 0 && h > 0) setDrawn({ data, shape: `${w} × ${h}`, broken: false });
          }}
          onError={() => setDrawn({ data, shape: null, broken: true })}
        />
      ) : (
        <p className="muted">
          {image.state === "tooLarge"
            ? "Too large to show."
            : image.state === "notDownloaded"
              ? "Stored with Git LFS, and not downloaded to this computer."
              : "This image can't be shown. It may be damaged."}
        </p>
      )}
    </figure>
  );
}
