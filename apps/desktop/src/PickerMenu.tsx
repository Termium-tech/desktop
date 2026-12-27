import { tr } from "./i18n";
import { useLayoutEffect, useRef, type RefObject } from "react";
import { type LucideIcon } from "lucide-react";
import { Keys } from "./Chrome";

export type Action = {
  label: string;
  icon: LucideIcon;
  run: () => void;
  keys?: string;
  detail?: string;
  divider?: boolean;
  disabled?: boolean;
  danger?: boolean;
};
export type Position = { x: number; y: number } | "footer" | "help" | "toolbar";

// Keep the menu in the same focus scope as the launcher, including inside a
// native modal. Right-click positions are viewport coordinates.
export function PickerMenu({
  actions,
  at,
  parent,
  label = tr("Действия"),
  keepFocus = false,
  close,
}: {
  actions: Action[];
  at: Position;
  parent?: RefObject<HTMLDivElement | null>;
  label?: string;
  keepFocus?: boolean;
  close: (focus: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const dismiss = useRef(close);
  dismiss.current = close;
  useLayoutEffect(() => {
    const menu = ref.current!;
    function place() {
      const box = parent?.current?.getBoundingClientRect() ?? {
        left: 0,
        top: 0,
        right: innerWidth,
        bottom: innerHeight,
      };
      const x =
        typeof at === "object"
          ? at.x
          : at === "help"
            ? box.left + 10
            : box.right - menu.offsetWidth - 10;
      const y =
        typeof at === "object"
          ? at.y
          : at === "toolbar"
            ? box.top + 42
            : box.bottom - menu.offsetHeight - 44;
      menu.style.left = Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8)) - box.left + "px";
      menu.style.top = Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8)) - box.top + "px";
    }
    function outside(e: Event) {
      if (
        !menu.contains(e.target as Node) &&
        (!parent || !(e.target as Element).closest("[data-picker-menu]"))
      )
        dismiss.current(false);
    }
    const away = () => dismiss.current(false);
    const scroll = (e: Event) => {
      if (!menu.contains(e.target as Node)) away();
    };
    const key = (e: KeyboardEvent) => {
      if (keepFocus && !menu.contains(e.target as Node)) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
        }
        away();
      }
    };
    place();
    if (!keepFocus)
      menu.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
    window.addEventListener("resize", place);
    window.addEventListener("blur", away);
    document.addEventListener("scroll", scroll, true);
    document.addEventListener("keydown", key, true);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("blur", away);
      document.removeEventListener("scroll", scroll, true);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [at, parent, keepFocus]);
  return (
    <div
      ref={ref}
      className={"picker-menu" + (!parent ? " context-menu" : "")}
      role="menu"
      aria-label={label}
      onMouseDown={(e) => {
        if (keepFocus) e.preventDefault();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" || e.key === "Tab") {
          e.preventDefault();
          close(true);
          return;
        }
        const buttons = Array.from(ref.current!.querySelectorAll<HTMLButtonElement>("button:enabled"));
        const i = buttons.findIndex((b) => b === document.activeElement);
        const next = (
          { ArrowUp: i - 1, ArrowDown: i + 1, Home: 0, End: buttons.length - 1 } as Record<
            string,
            number
          >
        )[e.key];
        if (next !== undefined) {
          e.preventDefault();
          buttons[(next + buttons.length) % buttons.length]?.focus();
        }
      }}
    >
      {actions.map(({ label, icon: Icon, keys, detail, run, divider, disabled, danger }) => (
        <button
          type="button"
          className={divider ? "break" : undefined}
          key={label}
          role="menuitem"
          disabled={disabled}
          data-danger={danger}
          aria-label={label}
          onClick={() => {
            close(true);
            run();
          }}
        >
          <Icon />
          <span>{label}</span>
          {detail && <small>{detail}</small>}
          {keys && <Keys combo={keys} />}
        </button>
      ))}
    </div>
  );
}
