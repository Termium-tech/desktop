import { tr } from "./i18n";
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";
import { Check, RotateCcw, Trash2, X } from "lucide-react";
import { fontStyle } from "./fonts";
import { isHex, terminalPalette } from "./themes";
import { contrast } from "./highlightRules";
import { makeMatcher } from "./terminalMatcher";
import type { Settings } from "./model";

export type StyleProps = { s: Settings; change: (patch: Partial<Settings>) => void };
export const plainInput = {
  autoComplete: "off",
  autoCorrect: "off",
  autoCapitalize: "off",
  spellCheck: false,
} as const;

export function StyleDialog({
  title,
  close,
  children,
  actions,
  small = false,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  actions: ReactNode;
  small?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showModal();
    el.querySelector<HTMLInputElement>("[data-focus]")?.focus({ preventScroll: true });
    return () => el.close?.();
  }, []);
  return (
    <dialog
      className={"style-dialog" + (small ? " is-small" : "")}
      ref={ref}
      aria-labelledby={heading}
      onCancel={(e) => {
        e.stopPropagation();
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) close();
      }}
    >
      <header>
        <h2 id={heading}>{title}</h2>
        <button className="icon" aria-label={tr("Закрыть редактор")} onClick={close}>
          <X />
        </button>
      </header>
      <div className="style-body">{children}</div>
      <footer>{actions}</footer>
    </dialog>
  );
}

export function EditorActions({
  close,
  remove,
  save,
  disabled,
  subject,
  confirmText,
}: {
  close: () => void;
  remove?: () => void;
  save: () => void;
  disabled: boolean;
  subject: "rule" | "theme";
  confirmText?: string;
}) {
  const [confirm, setConfirm] = useState(false);
  const removal = subject === "rule" ? tr("Удалить правило") : tr("Удалить тему");
  if (confirm)
    return (
      <>
        <span className="style-confirm">{confirmText ?? removal + "?"}</span>
        <button className="secondary" onClick={() => setConfirm(false)}>
          {tr("Оставить")}
        </button>
        <button className="danger" onClick={remove}>
          {tr("Удалить")}
        </button>
      </>
    );
  return (
    <>
      {remove && (
        <button
          className="icon style-delete"
          aria-label={removal}
          title={removal}
          onClick={() => setConfirm(true)}
        >
          <Trash2 />
        </button>
      )}
      <button className="secondary" onClick={close}>
        {tr("Отмена")}
      </button>
      <button className="primary" onClick={save} disabled={disabled}>
        {tr("Сохранить")}
      </button>
    </>
  );
}

export function Switch({
  label,
  checked,
  change,
  compact = false,
}: {
  label: string;
  checked: boolean;
  change: (v: boolean) => void;
  compact?: boolean;
}) {
  return (
    <label className="style-switch pref-switch">
      {!compact && <span>{label}</span>}
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={checked}
        onChange={(e) => change(e.target.checked)}
      />
    </label>
  );
}

const swatches = [
  "#ff7379",
  "#ffad62",
  "#fbc555",
  "#9be272",
  "#61dbae",
  "#5bd6f0",
  "#74aaff",
  "#a592ff",
  "#f281c0",
  "#ffffff",
  "#ad263d",
  "#b04912",
  "#896100",
  "#387829",
  "#158273",
  "#037789",
  "#275bc7",
  "#7d45b6",
  "#ac2c74",
  "#191a1b",
];
type HSV = { h: number; s: number; v: number };
function fromHex(hex: string): HSV {
  const r = parseInt(hex.slice(1, 3), 16) / 255,
    g = parseInt(hex.slice(3, 5), 16) / 255,
    b = parseInt(hex.slice(5, 7), 16) / 255;
  const v = Math.max(r, g, b),
    d = v - Math.min(r, g, b);
  const h = !d ? 0 : v === r ? (g - b) / d : v === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s: v ? d / v : 0, v };
}
function toHex({ h, s, v }: HSV) {
  return (
    "#" +
    [5, 3, 1]
      .map((n) => {
        const k = (n + h / 60) % 6;
        return Math.round(255 * v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1))))
          .toString(16)
          .padStart(2, "0");
      })
      .join("")
  );
}
const clamp = (v: number) => Math.max(0, Math.min(1, v));
function ColorEditor({
  value,
  label,
  change,
  close,
  reset,
  background,
}: {
  value: string;
  label: string;
  change: (color: string) => void;
  close: () => void;
  reset?: () => void;
  background?: string;
}) {
  const [color, set] = useState(() => fromHex(value));
  const [typed, type] = useState(value);
  const update = (hsv: HSV) => {
    set(hsv);
    type(toHex(hsv));
  };
  const pick = (raw: string) => {
    type(raw);
    const full = raw.startsWith("#") ? raw : "#" + raw;
    if (isHex(full)) set(fromHex(full));
  };
  const valid = isHex(typed.startsWith("#") ? typed : "#" + typed);
  const point = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    update({
      ...color,
      s: clamp((e.clientX - r.left) / r.width),
      v: clamp(1 - (e.clientY - r.top) / r.height),
    });
  };
  const apply = () => {
    if (valid) {
      change(toHex(color));
      close();
    }
  };
  const hex = toHex(color);
  return (
    <StyleDialog
      small
      title={label}
      close={close}
      actions={
        <>
          {reset && (
            <button
              className="look-action style-auto"
              onClick={() => {
                reset();
                close();
              }}
            >
              <RotateCcw />
              {tr("Цвет темы")}
            </button>
          )}
          <button className="primary" disabled={!valid} onClick={apply}>
            {tr("Применить")}
          </button>
        </>
      }
    >
      <div
        className="color-square"
        style={{ backgroundColor: "hsl(" + color.h + " 100% 50%)" }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          point(e);
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) point(e);
        }}
      >
        <i style={{ left: color.s * 100 + "%", top: (1 - color.v) * 100 + "%", background: hex }} />
      </div>
      <input
        className="color-hue"
        type="range"
        min="0"
        max="360"
        step="1"
        value={color.h}
        aria-label={tr("Оттенок")}
        onChange={(e) => update({ ...color, h: e.currentTarget.valueAsNumber })}
      />
      <div className="color-presets">
        {swatches.map((s) => (
          <button
            key={s}
            onClick={() => pick(s)}
            aria-label={s}
            title={s}
            style={{ background: s, color: contrast(s, "#ffffff") > 3 ? "white" : "black" }}
          >
            {s === hex && <Check />}
          </button>
        ))}
      </div>
      <div className="color-hex">
        <span style={{ background: hex }} />
        <input
          {...plainInput}
          aria-label={tr("Цвет HEX")}
          value={typed}
          maxLength={7}
          aria-invalid={!valid}
          onChange={(e) => pick(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") apply();
          }}
        />
        {background && (
          <span
            className="color-test"
            title={tr("На фоне терминала")}
            style={{ background, color: hex }}
          >
            Aa 01
          </span>
        )}
      </div>
      {!valid ? (
        <small role="alert">{tr("Укажите цвет в формате #RRGGBB.")}</small>
      ) : background && contrast(hex, background) < 3 ? (
        <small className="look-warning">{tr("Низкий контраст с фоном терминала.")}</small>
      ) : null}
    </StyleDialog>
  );
}
type ColorProps = {
  value: string;
  label: string;
  change: (color: string) => void;
  reset?: () => void;
  background?: string;
  compact?: boolean;
};
export function ColorButton({ compact = false, ...props }: ColorProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className={"color-button" + (compact ? " compact" : "")}
        aria-label={tr("Цвет — {0}", props.label)}
        title={props.label + " · " + props.value.toUpperCase()}
        onClick={() => setOpen(true)}
      >
        <span style={{ background: props.value }} />
        {!compact && <span>{props.label}</span>}
      </button>
      {open && <ColorEditor {...props} close={() => setOpen(false)} />}
    </>
  );
}

export const sampleLog =
  "INFO  connected to 192.0.2.14:22\nOK    [2001:db8::14]:443  00:1A:2B:3C:4D:5E\nWARN  retry in 5s  •  ERROR timeout";
export function LogPreview({
  s,
  text = sampleLog,
  prompt = false,
  label = tr("Предпросмотр подсветки"),
}: {
  s: Settings;
  text?: string;
  prompt?: boolean;
  label?: string;
}) {
  const c = terminalPalette(s);
  const { highlight, highlightRules, palette, customPalettes } = s;
  const match = useMemo(
    () => makeMatcher({ highlight, highlightRules, palette, customPalettes }),
    [highlight, highlightRules, palette, customPalettes],
  );
  const lines = text.split("\n");
  return (
    <div
      className="pref-terminal log-preview"
      role="region"
      aria-label={label}
      style={{
        ...fontStyle(s.fontFamily),
        fontSize: s.fontSize,
        lineHeight: s.lineHeight,
        background: c.background,
        color: c.foreground,
      }}
    >
      {prompt && (
        <div>
          <span style={{ color: c.green }}>dev@atlas</span> <span style={{ color: c.blue }}>~/app</span>{" "}
          $ tail service.log
        </div>
      )}
      {lines.map((line, i) => {
        let pos = 0;
        const parts: ReactNode[] = [];
        for (const span of match(line)) {
          parts.push(
            line.slice(pos, span.start),
            <span key={span.start} data-match={span.id} style={{ color: span.color }}>
              {line.slice(span.start, span.end)}
            </span>,
          );
          pos = span.end;
        }
        return (
          <div key={i}>
            {parts}
            {line.slice(pos)}
            {!line && "\u00a0"}
          </div>
        );
      })}
      {prompt && (
        <div>
          <span style={{ color: c.green }}>dev@atlas</span> <span style={{ color: c.blue }}>~/app</span>{" "}
          ${" "}
          <span
            style={{ background: c.cursor }}
            className={"preview-cursor " + s.cursor + (s.blink ? " blink" : "")}
          />
        </div>
      )}
    </div>
  );
}
