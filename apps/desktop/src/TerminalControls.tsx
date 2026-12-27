import { tr } from "./i18n";
import { useRef, useState } from "react";
import { Check, ChevronUp, Keyboard, MousePointer2 } from "lucide-react";
import { PickerMenu } from "./PickerMenu";
import type { Settings } from "./model";
import { terminalControls } from "./preferences";

type Mode = Settings["terminalControls"];
export type ClipboardStatus = { text: string; error?: boolean };

export function TerminalControls({
  mode,
  change,
  send,
  focus,
  status,
}: {
  mode: Mode;
  change: (value: Mode) => void;
  send: (data: string) => void;
  focus: () => void;
  status: ClipboardStatus | null;
}) {
  const [menu, openMenu] = useState(false);
  const parent = useRef<HTMLDivElement>(null);
  const hint =
    mode === "classic"
      ? tr("Выделение копирует · ПКМ вставляет")
      : tr("Ctrl+C копирует · Ctrl+V вставляет");
  return (
    <div
      className="terminal-controls"
      ref={parent}
      role="group"
      aria-label={tr("Управление терминалом")}
    >
      <button
        type="button"
        className="term-mode"
        data-picker-menu=""
        title={tr("Изменить управление во всех терминалах. {0}", hint)}
        aria-label={tr("Управление · {0}", terminalControls[mode])}
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => {
          if (menu) focus();
          openMenu(!menu);
        }}
      >
        {mode === "classic" ? <MousePointer2 /> : <Keyboard />}
        <span>{terminalControls[mode]}</span>
        <ChevronUp />
      </button>
      <span className="term-hint" hidden={!!status}>
        {hint}
      </span>
      <span role="status" className="term-status" data-error={!!status?.error}>
        {status?.text}
      </span>
      <div className="term-send">
        <span>{tr("Отправить")}</span>
        {(["C", "V"] as const).map((key) => (
          <button
            type="button"
            key={key}
            aria-label={tr("Отправить Ctrl+{0}", key)}
            title={
              key === "C"
                ? tr("Отправить Ctrl+C в терминал · прервать команду")
                : tr("Отправить Ctrl+V в терминал · управляющий символ ^V")
            }
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              focus();
              send(key === "C" ? "\x03" : "\x16");
            }}
          >
            <kbd>Ctrl</kbd>
            <kbd>{key}</kbd>
          </button>
        ))}
      </div>
      {menu && (
        <PickerMenu
          parent={parent}
          at="help"
          label={tr("Выбрать управление")}
          close={(restore) => {
            openMenu(false);
            if (restore) focus();
          }}
          actions={(["classic", "adapted"] as const).map((value) => ({
            icon: value === mode ? Check : value === "classic" ? MousePointer2 : Keyboard,
            label: terminalControls[value],
            detail: value === "classic" ? tr("Мышь") : "Ctrl+C / V",
            run: () => change(value),
          }))}
        />
      )}
    </div>
  );
}
