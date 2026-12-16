import { setDiffLayout, useDiffLayout } from "../lib/diffLayout";
import { Icon } from "./Icon";

/** Switches every diff between one column and side by side. */
export function DiffLayoutButton() {
  const split = useDiffLayout() === "split";
  return (
    <button
      className="header-btn icon-btn"
      aria-pressed={split}
      aria-label="Side by side"
      title={split ? "Show old and new lines in one column" : "Show old and new lines side by side"}
      onClick={() => setDiffLayout(split ? "unified" : "split")}
    >
      <Icon name="columns" size={15} />
    </button>
  );
}
