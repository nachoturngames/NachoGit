import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

interface Choice {
  label: string;
  disabled?: boolean;
  title?: string;
}

export type MenuItem =
  | (Choice & {
      onSelect: () => void;
      danger?: boolean;
      /** Whether this is the one in use, in a list of which one is. */
      checked?: boolean;
    })
  /** Opens a menu of its own beside it. */
  | (Choice & { items: MenuItem[] })
  | "separator";

export interface MenuSpec {
  x: number;
  y: number;
  /** Put the menu's bottom edge at `y` rather than its top, for a button low on the screen. */
  above?: boolean;
  items: MenuItem[];
}

/** How far from the window's edge a menu stays. */
const MARGIN = 4;
/** How long the pointer rests on an item before its submenu opens, or another's closes. */
const HOVER_DELAY = 140;

/**
 * A right-click menu at a screen position. Closes on outside click, Escape,
 * scrolling elsewhere, or blur. A menu taller than the window scrolls.
 */
export function ContextMenu({ spec, onClose }: { spec: MenuSpec; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const outside = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Capture phase: close the menu without also closing the diff view.
      e.stopPropagation();
      // Or macOS takes the window out of full screen too.
      e.preventDefault();
      onClose();
    };
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("wheel", outside, { passive: true });
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("wheel", outside);
    };
  }, [onClose]);

  const place = useCallback(
    (width: number, height: number) => ({
      left: Math.min(spec.x, window.innerWidth - width - MARGIN),
      top: Math.min(spec.above ? spec.y - height : spec.y, window.innerHeight - height - MARGIN),
    }),
    [spec],
  );

  return (
    <div ref={ref}>
      <MenuList items={spec.items} place={place} focusFirst onClose={onClose} />
    </div>
  );
}

interface MenuListProps {
  items: MenuItem[];
  label?: string;
  /** Where to put a menu of this size. It's then kept inside the window. */
  place: (width: number, height: number) => { left: number; top: number };
  /** Put the keyboard on the first item, rather than leave it where it is. */
  focusFirst: boolean;
  /** Closes every menu. */
  onClose: () => void;
  /** Goes back to the menu this one opened from. */
  onBack?: () => void;
}

function MenuList({ items, label, place, focusFirst, onClose, onBack }: MenuListProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  // The item whose submenu is open, and whether it was opened to use from the keyboard.
  const [open, setOpen] = useState<{ index: number; focus: boolean } | null>(null);
  const hover = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(hover.current), []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const { left, top } = place(width, height);
    setPos({ left: Math.max(MARGIN, left), top: Math.max(MARGIN, top) });
  }, [place]);

  /** This menu's own buttons that can be used, not those of a submenu. */
  const buttons = () => [
    ...(ref.current?.querySelectorAll<HTMLButtonElement>(
      ":scope > button:not(:disabled), :scope > .menu-parent > button:not(:disabled)",
    ) ?? []),
  ];
  useLayoutEffect(() => {
    if (focusFirst) buttons()[0]?.focus();
  }, [focusFirst, items]);

  function show(next: typeof open) {
    window.clearTimeout(hover.current);
    setOpen(next);
  }

  // A short wait lets the pointer cut across other items on its way to a submenu.
  function hoverOver(index: number, hasItems: boolean) {
    window.clearTimeout(hover.current);
    if (open?.index === index) return;
    hover.current = window.setTimeout(() => setOpen(hasItems ? { index, focus: false } : null), HOVER_DELAY);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowLeft" && onBack) {
      e.preventDefault();
      e.stopPropagation();
      onBack();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    e.stopPropagation();
    const all = buttons();
    if (all.length === 0) return;
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    all[(at + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
    show(null);
  }

  const checkable = items.some((item) => item !== "separator" && "checked" in item);

  return (
    <div
      ref={ref}
      className={`context-menu${checkable ? " checkable" : ""}`}
      role="menu"
      aria-label={label}
      style={pos}
      onKeyDown={onKeyDown}
      // An open submenu would stay behind.
      onScroll={(e) => e.target === e.currentTarget && show(null)}
    >
      {items.map((item, i) => {
        if (item === "separator") return <div key={i} className="menu-separator" role="separator" />;
        if ("items" in item)
          return (
            <Submenu
              key={i}
              item={item}
              open={open?.index === i ? open : null}
              onHover={() => hoverOver(i, !item.disabled)}
              onOpen={() => show({ index: i, focus: true })}
              onBack={() => show(null)}
              onClose={onClose}
            />
          );
        const { checked } = item;
        return (
          <button
            key={i}
            role={checked === undefined ? "menuitem" : "menuitemradio"}
            aria-checked={checked}
            className={item.danger ? "danger" : undefined}
            disabled={item.disabled}
            title={item.title}
            onMouseEnter={() => hoverOver(i, false)}
            onClick={() => {
              onClose();
              item.onSelect();
            }}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

function Submenu(props: {
  item: Choice & { items: MenuItem[] };
  open: { focus: boolean } | null;
  onHover: () => void;
  onOpen: () => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const { item, open, onBack } = props;
  const ref = useRef<HTMLButtonElement>(null);
  // Beside its item, on whichever side has room.
  const place = useCallback((width: number, height: number) => {
    const at = ref.current?.getBoundingClientRect() ?? new DOMRect();
    const right = at.right + 2;
    return {
      left: right + width > window.innerWidth - MARGIN ? at.left - width - 2 : right,
      top: Math.min(at.top - 5, window.innerHeight - height - MARGIN),
    };
  }, []);
  return (
    // Entering the submenu counts too: it keeps the menu from closing it.
    <div className="menu-parent" onMouseEnter={props.onHover}>
      <button
        ref={ref}
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open !== null}
        disabled={item.disabled}
        title={item.title}
        onClick={props.onOpen}
        onKeyDown={(e) => {
          if (e.key !== "ArrowRight") return;
          e.preventDefault();
          props.onOpen();
        }}
      >
        {item.label}
      </button>
      {open && (
        <MenuList
          items={item.items}
          label={item.label}
          place={place}
          focusFirst={open.focus}
          onClose={props.onClose}
          onBack={() => {
            ref.current?.focus();
            onBack();
          }}
        />
      )}
    </div>
  );
}
