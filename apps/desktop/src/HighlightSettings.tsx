import { tr } from "./i18n";
import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  GripVertical,
  Pencil,
  Plus,
  RotateCcw,
  X,
} from "lucide-react";
import { isUserId, terminalPalette, userId, validName } from "./themes";
import {
  isAddress,
  makeRule,
  maxCustomRules,
  maxPattern,
  moveRule,
  resetColors,
  restoredRules,
  ruleExample,
  ruleInk,
  ruleIssue,
  standardRules,
  wordsOf,
  type HighlightRule,
} from "./highlightRules";
import {
  ColorButton,
  EditorActions,
  LogPreview,
  plainInput,
  sampleLog,
  StyleDialog,
  Switch,
  type StyleProps,
} from "./StyleControls";
import type { Settings } from "./model";

function RuleEditor({
  s,
  initial,
  save,
  remove,
  close,
}: {
  s: Settings;
  initial: HighlightRule;
  save: (r: HighlightRule) => void;
  remove?: () => void;
  close: () => void;
}) {
  const [draft, set] = useState(initial);
  const [test, setTest] = useState<string | null>(null);
  const [otherPattern, storePattern] = useState("");
  const update = (patch: Partial<HighlightRule>) => set({ ...draft, ...patch });
  const original = standardRules().find((r) => r.id === draft.id);
  const words = draft.kind === "words" ? wordsOf(draft) : [];
  const name = draft.name.trim() || (!original ? (words[0] ?? draft.pattern).trim().slice(0, 48) : "");
  const taken = s.highlightRules.some(
    (r) => r.id !== draft.id && r.name.toLowerCase() === name.toLowerCase(),
  );
  const issue = ruleIssue(draft);
  const nameError = taken
    ? tr("Это имя уже занято.")
    : name && !validName(name)
      ? tr("Проверьте название.")
      : "";
  const valid = !issue && !nameError && !!name;
  const submit = () => {
    if (!valid) return;
    save({
      ...draft,
      name,
      pattern: draft.kind === "words" ? words.join("\n") : draft.pattern,
      excluded: words.filter((w) => draft.excluded.includes(w)),
    });
  };
  const palette = terminalPalette(s);
  const color = ruleInk(draft, s.palette, palette);
  const title = original ? original.name : remove ? tr("Изменить правило") : tr("Новое правило");
  const sample = isAddress(draft)
    ? "client " + ruleExample(draft) + " connected"
    : draft.kind === "regex"
      ? "HTTP 503  /api/v2  192.0.2.14  242 ms"
      : words.join("   ");
  return (
    <StyleDialog
      title={title}
      close={close}
      actions={
        <EditorActions close={close} subject="rule" remove={remove} disabled={!valid} save={submit} />
      }
    >
      {!original && (
        <>
          <label className="look-field">
            {tr("Название")}
            <input
              {...plainInput}
              data-focus
              maxLength={48}
              value={draft.name}
              placeholder={tr("Можно оставить пустым")}
              onChange={(e) => update({ name: e.target.value })}
            />
          </label>
          {nameError && (
            <span className="look-warning" role="alert">
              {nameError}
            </span>
          )}
          <div className="look-segment" role="group" aria-label={tr("Тип правила")}>
            {(["words", "regex"] as const).map((kind) => (
              <button
                key={kind}
                aria-pressed={draft.kind === kind}
                onClick={() => {
                  if (draft.kind !== kind) {
                    storePattern(draft.pattern);
                    update({ kind, pattern: otherPattern });
                  }
                }}
              >
                {kind === "words" ? tr("Слова и фразы") : tr("Регулярное выражение")}
              </button>
            ))}
          </div>
        </>
      )}
      {draft.kind === "words" && (
        <>
          <label className="look-field">
            {tr("Слова и фразы")}
            <textarea
              {...plainInput}
              rows={3}
              value={draft.pattern}
              maxLength={2048}
              placeholder={tr("Каждое слово или фраза с новой строки")}
              onChange={(e) => update({ pattern: e.target.value })}
            />
          </label>
          <small>
            {tr("Одна фраза на строку. Нажмите на слово ниже, чтобы отключить или вернуть его.")}
          </small>
          {!!words.length && (
            <div className="rule-words">
              {words.map((word, i) => {
                const enabled = !draft.excluded.includes(word);
                return (
                  <button
                    key={i}
                    aria-pressed={enabled}
                    aria-label={word}
                    onClick={() =>
                      update({
                        excluded: enabled
                          ? [...draft.excluded, word]
                          : draft.excluded.filter((w) => w !== word),
                      })
                    }
                  >
                    {enabled ? <Check /> : <X />}
                    <span>{word}</span>
                  </button>
                );
              })}
            </div>
          )}
          <Switch
            label={tr("Только целые слова")}
            checked={draft.whole}
            change={(whole) => update({ whole })}
          />
        </>
      )}
      {draft.kind === "regex" && (
        <>
          <label className="look-field">
            {tr("Выражение RE2")}
            <input
              {...plainInput}
              className="rule-regex"
              maxLength={maxPattern}
              value={draft.pattern}
              placeholder="HTTP [45][0-9]{2}"
              onChange={(e) => update({ pattern: e.target.value })}
            />
          </label>
          <small>{tr("Без разделителей /…/. До {0} символов.", maxPattern)}</small>
        </>
      )}
      {isAddress(draft) ? (
        <small>
          {draft.kind === "ipv6"
            ? tr(
                "Полные и сокращённые адреса, включая адреса с указанием интерфейса и IPv4 внутри IPv6.",
              )
            : draft.kind === "ipv4"
              ? tr("Четыре числа от 0 до 255. Маска сети и порт не окрашиваются.")
              : tr("Шесть пар с двоеточиями или дефисами, а также группы вида 001a.2b3c.4d5e.")}
        </small>
      ) : (
        <Switch
          label={tr("Учитывать регистр")}
          checked={draft.sensitive}
          change={(sensitive) => update({ sensitive })}
        />
      )}
      {issue && draft.pattern && (
        <span role="alert" className="look-warning">
          {issue}
        </span>
      )}
      <div className="style-line">
        <ColorButton
          compact
          label={name || tr("Новое правило")}
          value={color}
          background={palette.background}
          change={(v) => update({ colors: { ...draft.colors, [s.palette]: v } })}
          reset={() => set(resetColors([draft], s.palette)[0]!)}
        />
        <span>{tr("Цвет в теме «{0}»", palette.name)}</span>
        {original && (
          <button
            className="look-action"
            onClick={() => set({ ...original, colors: resetColors([draft], s.palette)[0]!.colors })}
          >
            <RotateCcw />
            {tr("По умолчанию")}
          </button>
        )}
      </div>
      <div className="style-example">
        <label className="look-field">
          {tr("Проверить правило")}
          <input
            {...plainInput}
            maxLength={512}
            value={test ?? sample.slice(0, 512)}
            onChange={(e) => setTest(e.target.value)}
          />
        </label>
        <LogPreview
          label={tr("Предпросмотр правила")}
          s={{ ...s, highlight: true, highlightRules: issue ? [] : [{ ...draft, enabled: true }] }}
          text={test ?? sample.slice(0, 512)}
        />
      </div>
    </StyleDialog>
  );
}

type Drag = { from: number; to: number; offset: number };
function RuleList({ s, change, edit }: { edit: (r: HighlightRule) => void } & StyleProps) {
  const list = useRef<HTMLOListElement>(null);
  const [drag, show] = useState<Drag | null>(null);
  const release = useRef<((commit: boolean) => void) | null>(null);
  useLayoutEffect(() => () => release.current?.(false), []);
  const [notice, announce] = useState("");
  const rules = s.highlightRules;
  const palette = terminalPalette(s);
  const move = (from: number, to: number) => {
    const next = moveRule(rules, from, to);
    if (next === rules) return;
    change({ highlightRules: next });
    announce(tr("{0} · {1} из {2}", rules[from]!.name, to + 1, rules.length));
  };
  const begin = (e: PointerEvent<HTMLButtonElement>, from: number) => {
    if (!e.isPrimary || e.button !== 0 || release.current) return;
    e.preventDefault();
    const handle = e.currentTarget,
      el = list.current!,
      pane = el.closest<HTMLElement>(".pref-scroll")!;
    const start = e.clientY;
    const top = el.getBoundingClientRect().top;
    const height = el.getBoundingClientRect().height / rules.length;
    if (!height) return;
    const pointerId = e.pointerId;
    handle.setPointerCapture(pointerId);
    let y = start,
      frame = 0,
      to = from,
      moved = false;
    function update() {
      if (!moved && Math.abs(y - start) < 4) return;
      moved = true;
      const offset = y - start + top - el.getBoundingClientRect().top;
      to = Math.min(rules.length - 1, Math.max(0, from + Math.round(offset / height)));
      show({
        from,
        to,
        offset: Math.max(-height * from, Math.min(offset, (rules.length - 1 - from) * height)),
      });
    }
    function tick() {
      const bounds = pane.getBoundingClientRect();
      const edge =
        (pane.querySelector(".terminal-jumps")?.getBoundingClientRect().bottom ?? bounds.top) + 24;
      const delta =
        y < edge
          ? Math.max(-10, (y - edge) / 3)
          : Math.min(10, Math.max(0, (y - bounds.bottom + 24) / 3));
      if (moved && delta) {
        pane.scrollTop += delta;
        update();
      }
      frame = requestAnimationFrame(tick);
    }
    const track = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId === pointerId) {
        y = ev.clientY;
        update();
      }
    };
    const cancel = () => finish(false);
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    };
    const drop = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId === pointerId) {
        track(ev);
        finish(true);
      }
    };
    function finish(commit: boolean) {
      cancelAnimationFrame(frame);
      handle.removeEventListener("pointermove", track);
      handle.removeEventListener("pointerup", drop);
      handle.removeEventListener("lostpointercapture", cancel);
      handle.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      release.current = null;
      show(null);
      if (commit) move(from, to);
    }
    release.current = finish;
    handle.addEventListener("pointermove", track);
    handle.addEventListener("pointerup", drop);
    handle.addEventListener("lostpointercapture", cancel);
    handle.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    update();
    frame = requestAnimationFrame(tick);
  };
  return (
    <>
      <ol className="rule-list" ref={list} aria-label={tr("Приоритет правил")}>
        {rules.map((r, i) => {
          const replace = (rule: HighlightRule) =>
            change({ highlightRules: rules.map((x) => (x.id === rule.id ? rule : x)) });
          const held = drag?.from === i;
          const shift = !drag
            ? 0
            : drag.from < i && drag.to >= i
              ? -1
              : drag.from > i && drag.to <= i
                ? 1
                : 0;
          const style = held
            ? { transform: "translateY(" + drag.offset + "px)" }
            : shift
              ? { transform: "translateY(" + shift * 100 + "%)" }
              : undefined;
          return (
            <li
              key={r.id}
              className={"rule-row" + (held ? " held" : "") + (r.enabled ? "" : " muted")}
              style={style}
            >
              <button
                className="icon rule-grip"
                title={tr("Перетащите или используйте ↑ и ↓")}
                aria-label={tr("Приоритет — {0}", r.name)}
                onPointerDown={(e) => begin(e, i)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                    e.preventDefault();
                    move(i, i + (e.key === "ArrowUp" ? -1 : 1));
                    const target = e.currentTarget;
                    requestAnimationFrame(() => target.scrollIntoView?.({ block: "nearest" }));
                  }
                }}
              >
                <GripVertical />
                <span>{held ? drag.to + 1 : i + 1}</span>
              </button>
              <button
                className="rule-desc"
                onClick={() => edit(r)}
                aria-label={tr("Изменить — {0}", r.name)}
              >
                <strong>{r.name}</strong>
                <span>{ruleExample(r)}</span>
                <Pencil />
              </button>
              <div className="rule-move">
                <button
                  className="icon"
                  aria-label={tr("Выше — {0}", r.name)}
                  disabled={i === 0}
                  onClick={() => move(i, i - 1)}
                >
                  <ArrowUp />
                </button>
                <button
                  className="icon"
                  aria-label={tr("Ниже — {0}", r.name)}
                  disabled={i === rules.length - 1}
                  onClick={() => move(i, i + 1)}
                >
                  <ArrowDown />
                </button>
              </div>
              <ColorButton
                compact
                label={r.name}
                background={palette.background}
                value={ruleInk(r, s.palette, palette)}
                change={(v) => replace({ ...r, colors: { ...r.colors, [s.palette]: v } })}
                reset={() => replace(resetColors([r], s.palette)[0]!)}
              />
              <Switch
                compact
                label={tr("Подсвечивать {0}", r.name)}
                checked={r.enabled}
                change={(enabled) => replace({ ...r, enabled })}
              />
            </li>
          );
        })}
      </ol>
      <span className="sr-only" aria-live="polite">
        {notice}
      </span>
    </>
  );
}

export function HighlightSettings({ s, change }: StyleProps) {
  const [editor, edit] = useState<HighlightRule | null>(null);
  const [confirmReset, confirm] = useState(false);
  const [sample, update] = useState(sampleLog + "\nDEBUG service started");
  const [showSample, show] = useState(false);
  const rules = s.highlightRules;
  const restored = restoredRules(rules, s.palette);
  const standard = s.highlight && JSON.stringify(rules) === JSON.stringify(restored);
  const existing = editor && rules.some((r) => r.id === editor.id);
  const limit = rules.filter((r) => isUserId(r.id)).length >= maxCustomRules;
  const close = () => edit(null);
  return (
    <section className="pref-group highlights" data-anchor="highlight">
      <div className="look-title">
        <h2>{tr("Подсветка ключевых слов")}</h2>
        <Switch
          compact
          label={tr("Подсветка ключевых слов")}
          checked={s.highlight}
          change={(highlight) => change({ highlight })}
        />
      </div>
      <p>
        {s.highlight
          ? tr("Перетащите строку, чтобы изменить приоритет. При совпадении действует верхнее правило.")
          : tr("Подсветка выключена. Правила можно менять, их порядок и цвета сохранятся.")}
      </p>
      <div className="style-line rule-toolbar">
        <button
          className="secondary"
          disabled={limit}
          onClick={() => edit(makeRule(userId(), "", "words"))}
        >
          <Plus />
          {tr("Новое правило")}
        </button>
        <div>
          {rules.some((r) => r.colors[s.palette]) && (
            <button
              className="look-action"
              title={tr("Вернуть цвета темы «{0}»", terminalPalette(s).name)}
              onClick={() => change({ highlightRules: resetColors(rules, s.palette) })}
            >
              {tr("Сбросить цвета")}
            </button>
          )}
          <button className="look-action" disabled={standard} onClick={() => confirm(true)}>
            <RotateCcw />
            {tr("Сбросить правила")}
          </button>
        </div>
      </div>
      {limit && <p>{tr("Можно создать до {0} своих правил.", maxCustomRules)}</p>}
      <RuleList s={s} change={change} edit={edit} />
      <div className="style-line preview-head">
        <span>{tr("Пример · {0}", terminalPalette(s).name)}</span>
        <button className="look-action" aria-expanded={showSample} onClick={() => show(!showSample)}>
          {tr("Свой текст")}
          <ChevronDown />
        </button>
      </div>
      {showSample && (
        <textarea
          {...plainInput}
          aria-label={tr("Текст для проверки правил")}
          maxLength={2048}
          value={sample}
          onChange={(e) => update(e.target.value)}
        />
      )}
      <LogPreview s={s} text={sample} />
      {confirmReset && (
        <StyleDialog
          title={tr("Сбросить подсветку?")}
          close={() => confirm(false)}
          actions={
            <>
              <button className="secondary" onClick={() => confirm(false)}>
                {tr("Отмена")}
              </button>
              <button
                className="primary"
                onClick={() => {
                  change({ highlight: true, highlightRules: restored });
                  confirm(false);
                }}
              >
                {tr("Сбросить")}
              </button>
            </>
          }
        >
          <span>
            {tr(
              "Вернутся стандартные слова, порядок и цвета для палитры «{0}». Подсветка включится.",
              terminalPalette(s).name,
            )}
          </span>
          <small>
            {tr(
              "Свои правила останутся в конце списка выключенными. Их цвета и настройки других палитр сохранятся.",
            )}
          </small>
        </StyleDialog>
      )}
      {editor && (
        <RuleEditor
          s={s}
          initial={editor}
          close={close}
          save={(rule) => {
            change({
              highlightRules: existing
                ? rules.map((r) => (r.id === rule.id ? rule : r))
                : [rule, ...rules],
            });
            close();
          }}
          remove={
            existing && isUserId(editor.id)
              ? () => {
                  change({ highlightRules: rules.filter((r) => r.id !== editor.id) });
                  close();
                }
              : undefined
          }
        />
      )}
    </section>
  );
}
