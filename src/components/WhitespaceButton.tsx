import { setIgnoreWhitespace, useIgnoreWhitespace } from "../lib/whitespace";
import { Icon } from "./Icon";

/** Switches whether diffs show changes in whitespace alone. */
export function WhitespaceButton() {
  const ignoring = useIgnoreWhitespace();
  return (
    <button
      className="header-btn icon-btn"
      aria-pressed={ignoring}
      aria-label="Ignore whitespace"
      title={ignoring ? "Show changes in whitespace too" : "Leave out changes in whitespace alone"}
      onClick={() => setIgnoreWhitespace(!ignoring)}
    >
      <Icon name="space" size={15} />
    </button>
  );
}
