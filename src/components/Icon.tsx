/** Stroke icons drawn in the text color. Decorative: pair each with a visible label or an aria-label. */
const PATHS = {
  undo: (
    <>
      <path d="M9 14L4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </>
  ),
  redo: (
    <>
      <path d="M15 14l5-5-5-5" />
      <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
    </>
  ),
  pull: (
    <>
      <path d="M12 4v11" />
      <path d="M7 10l5 5 5-5" />
      <path d="M4 20h16" />
    </>
  ),
  push: (
    <>
      <path d="M12 20V9" />
      <path d="M7 14l5-5 5 5" />
      <path d="M4 4h16" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 11a8 8 0 1 0-2.3 5.7" />
      <path d="M20 4v7h-7" />
    </>
  ),
  sync: (
    <>
      <path d="M7 4v14" />
      <path d="M3 14l4 4 4-4" />
      <path d="M17 20V6" />
      <path d="M13 10l4-4 4 4" />
    </>
  ),
  fetch: (
    <>
      <path d="M6.5 17A4.5 4.5 0 0 1 6 8.1 6 6 0 0 1 17.5 9 4 4 0 0 1 18 17" />
      <path d="M12 11v9" />
      <path d="M9 17l3 3 3-3" />
    </>
  ),
  publish: (
    <>
      <path d="M6.5 17A4.5 4.5 0 0 1 6 8.1 6 6 0 0 1 17.5 9 4 4 0 0 1 18 17" />
      <path d="M12 20v-8" />
      <path d="M9 15l3-3 3 3" />
    </>
  ),
  branch: (
    <>
      <circle cx="6" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <circle cx="18" cy="8" r="2" />
      <path d="M6 7v10" />
      <path d="M18 10c0 4-6 3-11.5 7.5" />
    </>
  ),
  pullRequest: (
    <>
      <circle cx="6" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <circle cx="18" cy="19" r="2" />
      <path d="M6 7v10" />
      <path d="M18 17V9a4 4 0 0 0-4-4h-3" />
      <path d="M13.5 2.5L11 5l2.5 2.5" />
    </>
  ),
  stash: (
    <>
      <path d="M4 8h16v11H4z" />
      <path d="M7 4h10l3 4H4z" />
      <path d="M10 12h4" />
    </>
  ),
  columns: (
    <>
      <path d="M4 5h16v14H4z" />
      <path d="M12 5v14" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-4-4" />
    </>
  ),
  command: <path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3" />,
  chevron: <path d="M6 9l6 6 6-6" />,
  up: <path d="M6 15l6-6 6 6" />,
  space: <path d="M4 9v6h16V9" />,
  swap: <path d="M7 4v16M3 16l4 4 4-4M17 20V4M13 8l4-4 4 4" />,
  check: <path d="M5 12l5 5 9-10" />,
  cross: <path d="M6 6l12 12M18 6L6 18" />,
  tag: (
    <>
      <path d="M3 12V4h8l10 10-8 8z" />
      <circle cx="7.5" cy="8" r="1" />
    </>
  ),
  cloud: <path d="M7 18h10a4 4 0 0 0 .5-8A6 6 0 0 0 6 9a4.5 4.5 0 0 0 1 9z" />,
  folder: <path d="M3 6h6l2 2h10v11H3z" />,
  pencil: <path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4" />,
  terminal: (
    <>
      <path d="M5 7l5 5-5 5" />
      <path d="M13 18h7" />
    </>
  ),
  play: <path d="M7 4.5v15l12-7.5z" />,
  stop: <path d="M6 6h12v12H6z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  back: <path d="M15 18l-6-6 6-6" />,
  settings: (
    <>
      <path d="M4 7h9M19 7h1M4 17h1M11 17h9" />
      <circle cx="16" cy="7" r="3" />
      <circle cx="8" cy="17" r="3" />
    </>
  ),
  issue: (
    <>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="1.5" />
    </>
  ),
  lock: (
    <>
      <path d="M5 11h14v10H5z" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </>
  ),
  copy: (
    <>
      <path d="M9 9h11v11H9z" />
      <path d="M5 15H4V4h11v1" />
    </>
  ),
  grip: (
    <>
      <circle cx="9" cy="6" r="1" />
      <circle cx="15" cy="6" r="1" />
      <circle cx="9" cy="12" r="1" />
      <circle cx="15" cy="12" r="1" />
      <circle cx="9" cy="18" r="1" />
      <circle cx="15" cy="18" r="1" />
    </>
  ),
};

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16, strokeWidth = 1.8 }: { name: IconName; size?: number; strokeWidth?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name]}
    </svg>
  );
}

/** NachoGit's mark: a chip with three commits. */
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="logo">
      <path d="M12 3 L21 19.5 L3 19.5 Z" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <circle cx="12" cy="9.5" r="1.6" fill="currentColor" />
      <circle cx="8.5" cy="16" r="1.6" fill="currentColor" />
      <circle cx="15.5" cy="16" r="1.6" fill="currentColor" />
    </svg>
  );
}
