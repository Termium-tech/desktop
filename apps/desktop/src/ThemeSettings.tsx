import { tr } from "./i18n";
import { useLayoutEffect, useRef, useState } from "react";
import { Check, Pencil, Plus, RotateCcw } from "lucide-react";
import { contrast, resetColors } from "./highlightRules";
import {
  appFields,
  appTheme,
  appThemes,
  customColors,
  maxThemes,
  palettes,
  terminalFields,
  terminalPalette,
  themeStyle,
  userId,
  validName,
  type AppTheme,
  type CustomPalette,
  type Named,
  type Palette,
  type PaletteId,
} from "./themes";
import {
  ColorButton,
  EditorActions,
  LogPreview,
  plainInput,
  StyleDialog,
  type StyleProps,
} from "./StyleControls";
import type { Settings } from "./model";

function allPalettes(s: Settings): Array<[PaletteId, Palette]> {
  return [
    ...s.customPalettes.map((c) => [c.id, c] as [PaletteId, Palette]),
    ...(Object.entries(palettes) as [PaletteId, Palette][]),
  ];
}
function nameIssue(t: Named, others: Named[]) {
  if (!t.name.trim()) return "";
  if (!validName(t.name)) return tr("Проверьте название.");
  return others.some((x) => x.id !== t.id && x.name.toLowerCase() === t.name.trim().toLowerCase())
    ? tr("Такое название уже есть.")
    : "";
}
function Name({ value, change, issue }: { value: string; change: (v: string) => void; issue: string }) {
  return (
    <>
      <label className="look-field">
        {tr("Название темы")}
        <input
          {...plainInput}
          data-focus
          value={value}
          maxLength={48}
          onChange={(e) => change(e.target.value)}
        />
      </label>
      {issue && (
        <span className="look-warning" role="alert">
          {issue}
        </span>
      )}
    </>
  );
}
function PaletteSwatch({ c }: { c: Palette }) {
  return (
    <span
      className="pref-swatch"
      aria-hidden
      style={{ background: c.background, color: c.foreground, borderColor: c.foreground + "66" }}
    >
      <i />
      <span style={{ background: c.selectionBackground }}>
        <i />
        <i />
      </span>
      <span>
        <i style={{ color: c.green }} />
        <i />
        <i />
        <i style={{ color: c.cursor }} />
      </span>
    </span>
  );
}
function PaletteList({
  s,
  choose,
  compact = false,
}: {
  s: Settings;
  choose: (id: PaletteId) => void;
  compact?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!,
      selected = el.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (
      selected &&
      (selected.offsetTop < el.scrollTop ||
        selected.offsetTop + selected.offsetHeight > el.scrollTop + el.clientHeight)
    )
      el.scrollTop = selected.offsetTop - el.clientHeight / 2 + selected.offsetHeight / 2;
  }, [s.palette]);
  return (
    <div
      className={"pref-palettes" + (compact ? " compact" : "")}
      ref={ref}
      role="group"
      aria-label={tr("Темы терминала")}
    >
      {allPalettes(s).map(([id, c]) => (
        <button
          key={id}
          aria-label={c.name}
          title={c.name}
          aria-pressed={s.palette === id}
          onClick={() => choose(id)}
        >
          <PaletteSwatch c={c} />
          <span>{c.name}</span>
          {s.palette === id && <Check />}
        </button>
      ))}
    </div>
  );
}
function PaletteEditor({
  s,
  initial,
  close,
  save,
  remove,
}: {
  s: Settings;
  initial: CustomPalette;
  close: () => void;
  save: (theme: CustomPalette) => void;
  remove?: () => void;
}) {
  const [draft, set] = useState(initial);
  const patch = (patch: Partial<CustomPalette>) => set({ ...draft, ...patch });
  const palette = draft.id as PaletteId;
  const preview = { ...s, palette, customPalettes: [draft] };
  const issue = nameIssue(
    draft,
    allPalettes(s).map(([id, c]) => ({ id, name: c.name })),
  );
  const keys = Object.keys(terminalFields) as (keyof typeof terminalFields)[];
  const base = appTheme(s);
  const baseId = base.palette === palette ? "termium" : base.palette;
  const reference = terminalPalette({ ...s, palette: baseId });
  const changedBase = s.appThemes.some((t) => t.palette === draft.id);
  const editColor = (k: keyof typeof terminalFields, compact = false) => (
    <ColorButton
      key={k}
      compact={compact}
      value={draft[k]}
      label={terminalFields[k]}
      change={(v) => patch({ [k]: v })}
    />
  );
  return (
    <StyleDialog
      title={remove ? tr("Изменить тему терминала") : tr("Новая тема терминала")}
      close={close}
      actions={
        <EditorActions
          subject="theme"
          close={close}
          remove={remove}
          confirmText={
            changedBase
              ? tr("Удалить тему? В связанных темах приложения будет выбрана termium Dark.")
              : undefined
          }
          disabled={!!issue || !draft.name.trim()}
          save={() => save({ ...draft, name: draft.name.trim() })}
        />
      }
    >
      <Name value={draft.name} change={(name) => patch({ name })} issue={issue} />
      <div className="style-example">
        <LogPreview label={tr("Образец темы")} s={preview} prompt />
        <div
          className="ansi-example"
          style={{ background: draft.background }}
          aria-label={tr("Образец ANSI")}
        >
          {keys.slice(5).map((k, i) => (
            <span key={k} title={terminalFields[k]} style={{ color: draft[k] }}>
              {i < 8 ? 30 + i : 90 + i - 8}
            </span>
          ))}
        </div>
      </div>
      {contrast(draft.foreground, draft.background) < 3 && (
        <small className="look-warning">{tr("Текст плохо различим на выбранном фоне.")}</small>
      )}
      <div className="style-colors">{keys.slice(0, 5).map((k) => editColor(k))}</div>
      <div className="ansi-colors">
        <span>ANSI</span>
        {keys.slice(5, 13).map((k) => editColor(k, true))}
        <span>{tr("Яркие")}</span>
        {keys.slice(13).map((k) => editColor(k, true))}
      </div>
      <button className="look-action" onClick={() => patch(customColors(reference))}>
        <RotateCcw />
        {tr("Взять цвета «{0}»", reference.name)}
      </button>
    </StyleDialog>
  );
}

export function TerminalPalettes({ s, change }: StyleProps) {
  const [draft, edit] = useState<CustomPalette | null>(null);
  const current = terminalPalette(s);
  const selected = s.customPalettes.find((c) => c.id === s.palette);
  const app = appTheme(s);
  const base = app.palette;
  const close = () => edit(null);
  const remove = () => {
    const fallback = base === s.palette ? "termium" : base;
    change({
      palette: fallback,
      customPalettes: s.customPalettes.filter((t) => t.id !== s.palette),
      appThemes: s.appThemes.map((t) => (t.palette === s.palette ? { ...t, palette: "termium" } : t)),
      highlightRules: resetColors(s.highlightRules, s.palette),
    });
    close();
  };
  const save = (c: CustomPalette) => {
    const palette = c.id as PaletteId;
    const customPalettes = s.customPalettes.some((p) => p.id === palette)
      ? s.customPalettes.map((p) => (p.id === palette ? c : p))
      : [c, ...s.customPalettes];
    change({ customPalettes, palette });
    close();
  };
  return (
    <section className="pref-group palette-settings" data-anchor="palette">
      <div className="look-title">
        <h2>{tr("Тема терминала")}</h2>
        <div>
          {selected && (
            <button
              className="icon"
              title={tr("Изменить тему терминала")}
              aria-label={tr("Изменить тему терминала")}
              onClick={() => edit(selected)}
            >
              <Pencil />
            </button>
          )}
          <button
            className="look-action"
            disabled={s.customPalettes.length >= maxThemes}
            onClick={() => edit({ id: userId(), name: "", ...customColors(current) })}
          >
            <Plus />
            {tr("Создать тему")}
          </button>
        </div>
      </div>
      <PaletteList s={s} choose={(palette) => change({ palette })} />
      <div className="style-line palette-caption">
        <span title={current.name}>{current.name}</span>
        <button
          className="look-action"
          title={tr("Вернуть палитру и цвета подсветки по умолчанию для текущей темы приложения")}
          disabled={s.palette === base && !s.highlightRules.some((r) => r.colors[base])}
          onClick={() => change({ palette: base, highlightRules: resetColors(s.highlightRules, base) })}
        >
          <RotateCcw />
          {tr("К теме «{0}»", app.name)}
        </button>
      </div>
      <LogPreview s={s} label={tr("Предпросмотр темы")} prompt />
      {draft && (
        <PaletteEditor
          initial={draft}
          s={s}
          close={close}
          remove={draft.id === s.palette ? remove : undefined}
          save={save}
        />
      )}
    </section>
  );
}

function AppThemeEditor({
  s,
  initial,
  save,
  remove,
  close,
}: {
  s: Settings;
  initial: AppTheme;
  save: (theme: AppTheme) => void;
  remove?: () => void;
  close: () => void;
}) {
  const [draft, set] = useState(initial);
  const patch = (p: Partial<AppTheme>) => set({ ...draft, ...p });
  const issue = nameIssue(draft, [...s.appThemes, ...Object.values(appThemes)]);
  const legible = [draft.bg, draft.card, draft.panel].every(
    (background) => contrast(draft.text, background) >= 3,
  );
  const palette = terminalPalette({ ...s, palette: draft.palette });
  return (
    <StyleDialog
      title={remove ? tr("Изменить тему приложения") : tr("Новая тема приложения")}
      close={close}
      actions={
        <EditorActions
          close={close}
          subject="theme"
          remove={remove}
          save={() => save({ ...draft, name: draft.name.trim() })}
          disabled={!!issue || !draft.name.trim() || !legible}
        />
      }
    >
      <Name value={draft.name} issue={issue} change={(name) => patch({ name })} />
      <div className="application-example" style={themeStyle(draft)}>
        <div>
          <strong>termium</strong>
          <span>{tr("Все хосты")}</span>
          <span>{tr("Группы")}</span>
        </div>
        <div>
          <b>{tr("Все хосты")}</b>
          <div>
            <span>Atlas</span>
            <small>dev@192.0.2.14</small>
          </div>
        </div>
      </div>
      <div className="style-colors">
        {(Object.keys(appFields) as (keyof typeof appFields)[]).map((k) => (
          <ColorButton value={draft[k]} key={k} label={appFields[k]} change={(v) => patch({ [k]: v })} />
        ))}
      </div>
      {!legible && (
        <small className="look-warning" role="alert">
          {tr("Увеличьте контраст текста с фоном, панелью и блоками.")}
        </small>
      )}
      <div className="look-field">
        <span>{tr("Терминал по умолчанию · {0}", palette.name)}</span>
        <PaletteList
          compact
          s={{ ...s, palette: draft.palette }}
          choose={(palette) => patch({ palette })}
        />
      </div>
    </StyleDialog>
  );
}

export function ApplicationThemes({ s, change }: StyleProps) {
  const [draft, edit] = useState<AppTheme | null>(null);
  const active = appTheme(s);
  const selected = s.appThemes.find((t) => t.id === s.theme);
  const close = () => edit(null);
  const choose = (t: AppTheme, appThemes = s.appThemes) => {
    change({
      theme: t.id as Settings["theme"],
      appThemes,
      palette: s.palette === active.palette ? t.palette : s.palette,
    });
    close();
  };
  return (
    <>
      <div className="theme-picker">
        {[...Object.values(appThemes), ...s.appThemes].map((t) => (
          <button
            key={t.id}
            title={t.name}
            aria-label={t.name}
            aria-pressed={s.theme === t.id}
            onClick={() => choose(t)}
          >
            <span className="theme-preview" aria-hidden style={themeStyle(t)}>
              <span />
              <span />
              <span />
              <span />
            </span>
            <span>
              <span>{t.name}</span>
              {s.theme === t.id && <Check />}
            </span>
          </button>
        ))}
      </div>
      <div className="style-line appearance-tools">
        <button
          className="look-action"
          disabled={s.appThemes.length >= maxThemes}
          onClick={() => edit({ ...active, id: userId(), name: "", palette: s.palette })}
        >
          <Plus />
          {tr("Создать тему")}
        </button>
        {selected && (
          <button className="look-action" onClick={() => edit(selected)}>
            <Pencil />
            {tr("Изменить тему")}
          </button>
        )}
      </div>
      <p>
        {tr(
          "Палитра по умолчанию · {0}. Свою палитру можно выбрать в настройках терминала.",
          terminalPalette({ ...s, palette: active.palette }).name,
        )}
      </p>
      {draft && (
        <AppThemeEditor
          s={s}
          initial={draft}
          close={close}
          save={(t) =>
            choose(
              t,
              selected?.id === t.id
                ? s.appThemes.map((item) => (item.id === t.id ? t : item))
                : [...s.appThemes, t],
            )
          }
          remove={
            selected?.id === draft.id
              ? () =>
                  choose(
                    appThemes.midnight,
                    s.appThemes.filter((t) => t.id !== draft.id),
                  )
              : undefined
          }
        />
      )}
    </>
  );
}
