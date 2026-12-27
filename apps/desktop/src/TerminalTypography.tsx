import { tr } from "./i18n";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown, Minus, Plus, Search } from "lucide-react";
import { fonts, fontStyle, fontName, type FontName } from "./fonts";
import { LogPreview, plainInput, type StyleProps } from "./StyleControls";

const anchors = () =>
  [
    ["input", tr("Управление")],
    ["font", tr("Шрифт")],
    ["palette", tr("Темы")],
    ["highlight", tr("Подсветка")],
    ["session", tr("Сеанс")],
  ] as const;
export function TerminalJumps() {
  const ref = useRef<HTMLElement>(null);
  const [active, set] = useState<string>("input");
  useLayoutEffect(() => {
    const node = ref.current!,
      pane = node.closest<HTMLElement>(".pref-scroll")!;
    function refresh() {
      const last = Array.from(pane.querySelectorAll<HTMLElement>("[data-anchor]"))
        .filter((v) => v.getBoundingClientRect().top <= node.getBoundingClientRect().bottom + 24)
        .at(-1);
      set(last?.dataset.anchor ?? "input");
    }
    pane.addEventListener("scroll", refresh);
    return () => pane.removeEventListener("scroll", refresh);
  }, []);
  return (
    <nav className="terminal-jumps" ref={ref} aria-label={tr("Настройки терминала")}>
      {anchors().map(([id, label]) => (
        <button
          key={id}
          aria-current={active === id ? "location" : undefined}
          onClick={() => {
            const node = ref.current!,
              pane = node.closest<HTMLElement>(".pref-scroll")!;
            const section = pane.querySelector<HTMLElement>('[data-anchor="' + id + '"]')!;
            const top =
              id === "input"
                ? 0
                : pane.scrollTop +
                  section.getBoundingClientRect().top -
                  node.getBoundingClientRect().bottom -
                  8;
            pane.scrollTop = top;
            set(id);
          }}
        >
          {label}
        </button>
      ))}
    </nav>
  );
}

const allFonts = Object.keys(fonts) as FontName[];
function FontPicker({ s, change }: StyleProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  const [open, show] = useState(false);
  const [query, filter] = useState("");
  const [cursor, focus] = useState(0);
  const options = allFonts.filter((f) => fontName(f).toLowerCase().includes(query.trim().toLowerCase()));
  const close = () => {
    show(false);
    trigger.current?.focus({ preventScroll: true });
  };
  const select = (font: FontName) => {
    change({ fontFamily: font });
    close();
  };
  useLayoutEffect(() => {
    if (!open) return;
    const node = root.current!;
    const input = field.current!;
    input.focus({ preventScroll: true });
    const pane = node.closest<HTMLElement>(".pref-scroll")!;
    const bottom = pane.getBoundingClientRect().bottom;
    const needed = node.querySelector(".font-menu")!.getBoundingClientRect().bottom - bottom + 14;
    if (needed > 0) pane.scrollTop += needed;
    const outside = (e: Event) => {
      if (!node.contains(e.target as Node)) show(false);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (!open) return;
    const opt = document.getElementById(id + cursor);
    if (!opt) return;
    const list = opt.parentElement!;
    if (opt.offsetTop < list.scrollTop) list.scrollTop = opt.offsetTop;
    if (opt.offsetTop + opt.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = opt.offsetTop + opt.offsetHeight - list.clientHeight;
  }, [id, open, cursor, query]);
  return (
    <div
      className="font-picker"
      ref={root}
      onKeyDown={(e) => {
        if (!open) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          close();
        } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          if (options.length)
            focus((cursor + (e.key === "ArrowUp" ? -1 : 1) + options.length) % options.length);
        } else if (e.key === "Enter" && options[cursor]) {
          e.preventDefault();
          select(options[cursor]!);
        }
      }}
    >
      <button
        className="font-current"
        ref={trigger}
        aria-haspopup="listbox"
        aria-label={tr("Выбрать шрифт")}
        aria-expanded={open}
        onClick={() => {
          if (open) close();
          else {
            filter("");
            focus(allFonts.indexOf(s.fontFamily));
            show(true);
          }
        }}
      >
        <span style={fontStyle(s.fontFamily)}>{fontName(s.fontFamily)}</span>
        <ChevronDown />
      </button>
      {open && (
        <div className="font-menu">
          <div>
            <Search />
            <input
              {...plainInput}
              ref={field}
              type="text"
              role="combobox"
              aria-controls={id}
              aria-expanded
              aria-autocomplete="none"
              aria-activedescendant={options[cursor] ? id + cursor : undefined}
              value={query}
              aria-label={tr("Поиск шрифта")}
              placeholder={tr("Поиск шрифта")}
              onChange={(e) => {
                filter(e.target.value);
                focus(0);
              }}
            />
          </div>
          <div role="listbox" aria-label={tr("Шрифты")} id={id}>
            {options.map((f, i) => (
              <button
                id={id + i}
                key={f}
                role="option"
                aria-selected={f === s.fontFamily}
                data-active={cursor === i}
                style={fontStyle(f)}
                aria-label={fontName(f)}
                tabIndex={-1}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => select(f)}
              >
                <span>{fontName(f)}</span>
                <span aria-hidden>0O 1lI {"{}"} Жя</span>
                {s.fontFamily === f && <Check />}
              </button>
            ))}
            {!options.length && <p>{tr("Шрифты не найдены")}</p>}
          </div>
        </div>
      )}
    </div>
  );
}
export function TerminalTypography({ s, change }: StyleProps) {
  return (
    <section className="pref-group typography" data-anchor="font">
      <h2>{tr("Шрифт терминала")}</h2>
      <FontPicker s={s} change={change} />
      <div className="pref-row">
        {tr("Размер текста")}
        <span className="pref-stepper">
          <button
            className="secondary"
            aria-label={tr("Уменьшить шрифт")}
            disabled={s.fontSize <= 10}
            onClick={() => change({ fontSize: s.fontSize - 1 })}
          >
            <Minus />
          </button>
          <output aria-label={tr("Размер шрифта")}>{s.fontSize}</output>
          <button
            className="secondary"
            aria-label={tr("Увеличить шрифт")}
            disabled={s.fontSize >= 28}
            onClick={() => change({ fontSize: s.fontSize + 1 })}
          >
            <Plus />
          </button>
        </span>
      </div>
      <LogPreview s={s} label={tr("Предпросмотр терминала")} prompt />
    </section>
  );
}
