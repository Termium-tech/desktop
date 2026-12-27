import { tr } from "./i18n";
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import {
  ArrowDownAZ,
  ArrowUpZA,
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleHelp,
  Cloud,
  Command,
  Copy,
  CornerDownLeft,
  FilePlus2,
  Folder,
  FolderOpen,
  Hash,
  KeyRound,
  LayoutGrid,
  List,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  SlidersHorizontal,
  SquareTerminal,
  Star,
  StarOff,
  Terminal,
  X,
} from "lucide-react";
import { cmd, Keys, views } from "./Chrome";
import { HostGlyph } from "./Glyphs";
import { HostSystems, lookupSystem } from "./Systems";
import { Message } from "./Dialogs";
import { emptyHost, endpoint, type ConnectionMode, type Host } from "./model";
import {
  alternate,
  byName,
  fold,
  indexHosts,
  parseQuery,
  protocol,
  ranked,
  toggleMode,
  viewTitles,
  type SearchSpec,
} from "./hostSearch";
import { LibraryEmpty } from "./LibraryEmpty";
import type { VaultProps } from "./Vault";
import { PickerMenu, type Action, type Position } from "./PickerMenu";

import { useResultWindow } from "./useResultWindow";
type Props = VaultProps & { pins: Record<string, string> };
type Result = { host: Host; command?: never } | { command: Action; host?: never };
function Highlight({ text, spec }: { text: string; spec: SearchSpec }) {
  if (!spec.text) return text;
  const lower = fold(text);
  const hits = spec.terms
    .flatMap(({ value, alt, negate }) => {
      if (negate || !value) return [];
      const start = lower.indexOf(value);
      const i = start === -1 ? lower.indexOf(alt) : start;
      return i < 0 ? [] : [{ i, end: i + value.length }];
    })
    .sort((a, b) => a.i - b.i);
  let start = 0;
  const parts = [];
  for (const { i, end } of hits) {
    if (i < start) continue;
    parts.push(text.slice(start, i), <mark key={i}>{text.slice(i, end)}</mark>);
    start = end;
  }
  return (
    <>
      {parts}
      {text.slice(start)}
    </>
  );
}

function copyProfile(h: Host): Host {
  return {
    ...emptyHost,
    host: h.host,
    port: h.port,
    username: h.username,
    label: tr("{0} — копия", h.label),
    group: h.group,
    tags: h.tags,
    backspace: h.backspace,
  };
}

export function HostPicker(p: Props) {
  const { view, hosts, recent, prefs, connect, create, quick, local, settings, dismiss, group } = p;
  const spotlight = view === "search";
  const [mode, setMode] = useState<ConnectionMode>("shell");
  const [query, setQuery] = useState("");
  const [selected, select] = useState("");
  const [desc, reverse] = useState(false);
  const [grid, setGrid] = useState(() => {
    try {
      return localStorage.getItem("layout") === "grid";
    } catch {
      return false;
    }
  });
  function toggleLayout() {
    setGrid(!grid);
    try {
      localStorage.setItem("layout", grid ? "list" : "grid");
    } catch {
      // Keep the current view usable when WebView preferences are read-only.
    }
  }
  const [popup, open] = useState<{ at: Position; type: "actions" | "filters"; target?: string } | null>(
    null,
  );
  const [error, warn] = useState("");
  const [copied, confirm] = useState(false);
  const [checking, setChecking] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const spec = useMemo(() => parseQuery(query, mode), [query, mode]);
  const history = useMemo(() => new Set(recent), [recent]);
  const systems = useContext(HostSystems);
  const index = useMemo(
    () => indexHosts(hosts, (h) => lookupSystem(systems, h)?.name ?? ""),
    [hosts, systems],
  );
  const filtered = useMemo(() => {
    const results = ranked(index, spec, recent);
    if (spotlight || spec.text) return results;
    const by = (a: Host, b: Host) =>
      view === "history" ? recent.indexOf(a.id) - recent.indexOf(b.id) : byName(a.label, b.label);
    return results.sort((a, b) => by(a, b) * (desc ? -1 : 1));
  }, [index, spec, recent, desc, view, spotlight]);
  const tiles = grid && !spotlight && !spec.commands && view !== "known";
  function search(value: string) {
    setQuery(value);
    warn("");
    select("");
    open(null);
    if (scroll.current) scroll.current.scrollTop = 0;
    input.current?.focus({ preventScroll: true });
  }
  function changeMode(value: ConnectionMode) {
    setMode(value);
    if (spec.explicit) search(spec.text);
    input.current?.focus({ preventScroll: true });
  }
  function go(page: Parameters<typeof p.navigate>[0]) {
    dismiss?.();
    p.navigate(page);
  }
  function edit(host: Host) {
    select(host.id);
    p.edit(host);
  }
  function togglePopup(at: "footer" | "toolbar" | "help") {
    if (popup?.at === at) {
      open(null);
      input.current?.focus({ preventScroll: true });
    } else if (at === "footer") open({ at, type: "actions", target: active?.id });
    else open({ at, type: "filters" });
  }
  function refine(filter: string) {
    const base =
      spec.commands || spec.direct?.username || spec.explicit || spec.error ? "" : query.trim();
    search((base ? base + " " : "") + filter);
  }
  const basics: Action[] = [
    { label: tr("Добавить хост"), icon: Plus, run: () => create(), keys: prefs.hostShortcut },
    { label: tr("Локальный терминал"), icon: SquareTerminal, run: local, keys: prefs.localShortcut },
    { label: tr("Аккаунт и синхронизация"), icon: Cloud, run: settings },
  ];
  const filters: Action[] = [
    { label: tr("По тегу"), detail: tr("#тег"), icon: Hash, run: () => refine("#") },
    { label: tr("По пользователю"), detail: tr("@логин"), icon: Terminal, run: () => refine("@") },
    { label: tr("По группе"), detail: tr("group:имя"), icon: Folder, run: () => refine("group:") },
    { label: tr("По адресу"), detail: "host:*.net", icon: Server, run: () => refine("host:") },
    { label: tr("По системе"), detail: "os:ubuntu", icon: SquareTerminal, run: () => refine("os:") },
    { label: tr("Избранные"), detail: "is:favorite", icon: Star, run: () => refine("is:favorite ") },
    { label: tr("С SSH-ключом"), detail: "is:key", icon: KeyRound, run: () => refine("is:key ") },
    { label: tr("С паролем"), detail: "is:password", icon: Server, run: () => refine("is:password ") },
    { label: tr("Все команды"), icon: Command, divider: true, run: () => search("> ") },
  ];
  const commands: Action[] = [
    ...basics,
    {
      label: tr("Подключиться по SSH"),
      icon: Terminal,
      run: () => {
        setMode("shell");
        search("");
      },
    },
    {
      label: tr("Открыть SFTP"),
      icon: FolderOpen,
      run: () => {
        setMode("files");
        search("");
      },
    },
    ...p.sessions.map((s) => ({
      label: (s.profile ? (s.mode === "files" ? "SFTP" : "SSH") : tr("Сеанс")) + " · " + s.title,
      icon: s.mode === "files" ? Folder : Terminal,
      detail: [s.ended && tr("Сеанс завершён"), s.profile && endpoint(s.profile)]
        .filter(Boolean)
        .join(" · "),
      run: () => {
        dismiss?.();
        p.activate(s.id);
      },
    })),
    { label: tr("Настройки"), icon: Settings, run: settings, keys: prefs.settingsShortcut },
    ...(["all", "groups", "favorites", "keys", "known", "history"] as const).map((page) => ({
      label: viewTitles[page],
      icon: views[page],
      run: () => go(page),
    })),
    ...filters.slice(0, -1),
  ];
  const empty = !hosts.length && !query.trim() && spotlight;
  const hostRows = useMemo(() => filtered.map((host) => ({ host })), [filtered]);
  let items: Result[] = hostRows;
  if (spec.commands || empty) {
    const q = fold(spec.text);
    const list = empty
      ? basics
      : commands.filter((c) =>
          [c.label, c.detail ?? ""].some((s) => fold(s).includes(q) || fold(s).includes(alternate(q))),
        );
    items = list.map((command) => ({ command }));
  } else {
    if (!filtered.length && spec.text && !spec.error && spotlight) {
      items = [];
      const target = spec.direct;
      if (target)
        items.push({
          command: {
            label: tr("Подключиться по {0}", protocol(spec.mode)),
            detail: endpoint(target),
            icon: ArrowUpRight,
            run: () => quick(target, spec.mode),
          },
        });
      items.push({
        command: {
          label: tr("Добавить хост"),
          icon: Plus,
          run: () => create(target ?? undefined),
          keys: prefs.hostShortcut,
        },
      });
    }
  }
  const total = items.length;
  const headings = useMemo(() => {
    if (!spotlight || !total) return [];
    const result = [0];
    if (spec.text || !filtered.length) return result;
    const firstNormal = filtered.findIndex((h) => !h.favorite);
    if (firstNormal > 0) result.push(firstNormal);
    const other = filtered.findIndex((h) => !h.favorite && !history.has(h.id));
    if (other > 0 && other !== firstNormal) result.push(other);
    return result;
  }, [spotlight, total, spec.text, filtered, history]);
  const keyOf = (r: Result, i: number) => r.host?.id ?? "cmd-" + i;
  const pos = useMemo(
    () =>
      selected
        ? Math.max(
            0,
            items.findIndex((r, i) => keyOf(r, i) === selected),
          )
        : 0,
    [selected, items],
  );
  const target = items[pos];
  const active = target?.host;
  const activeId = target && keyOf(target, pos);
  const { scroll, current, start, end, before, after, virtual, onScroll } = useResultWindow(
    total,
    headings,
    pos,
    activeId,
    tiles,
    query,
  );
  function focusRow(i: number, wrap = false) {
    if (!total) return;
    i = wrap ? (i + total) % total : Math.max(0, Math.min(total - 1, i));
    const chosen = filtered[i];
    select(!spec.commands && chosen ? chosen.id : "cmd-" + i);
    input.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    open(null);
    if (spotlight) input.current?.focus({ preventScroll: true });
    if (spotlight && p.focus) input.current?.select();
  }, [spotlight, p.focus]);

  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => confirm(false), 1800);
    return () => clearTimeout(id);
  }, [copied]);
  useEffect(() => {
    if (popup?.target && active?.id !== popup.target) open(null);
  }, [active?.id, popup]);
  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      confirm(true);
    } catch {
      warn(tr("Не удалось скопировать адрес. Проверьте доступ к буферу обмена."));
    }
  }
  const actions: Action[] = active
    ? [
        {
          label: tr("Открыть SSH"),
          icon: Terminal,
          run: () => connect(active, "shell"),
          keys: spec.mode === "shell" ? "Enter" : "Shift+Enter",
        },
        {
          label: tr("Открыть SFTP"),
          icon: FolderOpen,
          run: () => connect(active, "files"),
          keys: spec.mode === "files" ? "Enter" : "Shift+Enter",
        },
        {
          label: tr("Изменить хост"),
          divider: true,
          icon: Pencil,
          run: () => edit(active),
          keys: cmd + "+E",
        },
        {
          label: active.favorite ? tr("Убрать из избранного") : tr("В избранное"),
          icon: active.favorite ? StarOff : Star,
          run: () => {
            select(active.id);
            void p.favorite(active).catch((e) => warn(String(e)));
          },
        },
        { label: tr("Скопировать адрес"), icon: Copy, run: () => void copyText(endpoint(active)) },
        ...(p.refreshSystem && !checking
          ? [
              {
                label: !prefs.detectOS
                  ? tr("Включить и определить ОС")
                  : lookupSystem(systems, active)
                    ? tr("Обновить сведения об ОС")
                    : tr("Определить ОС"),
                icon: RefreshCw,
                run: () => {
                  setChecking(true);
                  void p.refreshSystem!(active)
                    .catch((e) => warn(String(e)))
                    .finally(() => setChecking(false));
                },
              },
            ]
          : []),
        ...(view === "known" && p.pins[active.id]
          ? [
              {
                label: tr("Скопировать отпечаток"),
                icon: Copy,
                run: () => void copyText(p.pins[active.id]!),
              },
            ]
          : []),
        {
          label: tr("Дублировать без пароля и ключа"),
          icon: FilePlus2,
          run: () => create(copyProfile(active)),
        },
        { label: tr("Все команды"), icon: Command, divider: true, run: () => search("> ") },
      ]
    : [...basics, { label: tr("Все команды"), icon: Command, divider: true, run: () => search("> ") }];
  function invoke(item: Result, other = false) {
    if (!p.loaded || error || spec.error) return;
    if (item.host) connect(item.host, other ? toggleMode(spec.mode) : spec.mode);
    else if (other && spec.direct && item === items[0]) quick(spec.direct, toggleMode(spec.mode));
    else item.command.run();
  }
  function rightClick(e: MouseEvent, h: Host) {
    e.preventDefault();
    select(h.id);
    open({ at: { x: e.clientX, y: e.clientY }, type: "actions", target: h.id });
  }
  function keyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (popup) {
        open(null);
        input.current?.focus();
      } else if (query) search("");
      else if (dismiss) dismiss();
      else input.current?.blur();
      return;
    }
    if (mod && (e.code === "KeyE" || e.key.toLowerCase() === "e") && active) {
      e.preventDefault();
      if (!e.repeat) edit(active);
      return;
    }
    if (e.key === "ContextMenu" || (mod && e.key === "Enter") || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      if (!e.repeat) togglePopup("footer");
      return;
    }
    if (e.target !== input.current && !(e.target as Element).matches("[role=option]")) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (!e.repeat && target) invoke(target, e.shiftKey);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      focusRow(pos + (e.key === "ArrowDown" ? 1 : -1), true);
    }
    if (e.key === "PageDown" || e.key === "PageUp") {
      const count = Math.max(
        1,
        Math.floor((scroll.current?.clientHeight ?? 300) / (current.current?.offsetHeight || 56)),
      );
      e.preventDefault();
      focusRow(pos + (e.key === "PageDown" ? count : -count));
    }
    if (mod && (e.key === "Home" || e.key === "End")) {
      e.preventDefault();
      focusRow(e.key === "Home" ? 0 : total - 1);
    }
  }

  function section(result: Result) {
    if (!spotlight) return "";
    if (spec.commands) return tr("Команды");
    if (empty) return tr("Начать работу");
    if (!filtered.length && spec.text) return tr("Нет совпадений в хранилище");
    if (spec.text) return tr("Результаты");
    return result.host?.favorite
      ? tr("Избранное")
      : history.has(result.host?.id ?? "")
        ? tr("Недавние")
        : tr("Все хосты");
  }
  const selectedLabel = section(target ?? { command: basics[0]! });
  const showStatus = error || spec.error;
  const canOpen = !!target && !showStatus;
  const label = spec.commands ? tr("Команды") : spotlight ? tr("Поиск хостов") : tr("Поиск в списке");
  return (
    <div
      ref={root}
      className={spotlight ? "picker spotlight" : "picker list-picker"}
      onKeyDown={keyDown}
    >
      <div className={spotlight ? "search-line" : "library-tools"}>
        <div className={spotlight ? "query-field" : "library-filter"}>
          {spec.commands ? <Command /> : <Search />}
          <input
            ref={input}
            role="combobox"
            aria-label={label}
            aria-controls={listId}
            aria-expanded={!!items.length}
            aria-autocomplete="list"
            aria-activedescendant={target && pos >= start && pos < end ? listId + "-" + pos : undefined}
            autoCapitalize="none"
            spellCheck={false}
            autoCorrect="off"
            autoComplete="off"
            maxLength={512}
            placeholder={spotlight ? tr("Имя хоста, IP или user@host") : tr("Поиск хостов")}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          {query && (
            <button className="icon clear-query" title={tr("Очистить поиск")} onClick={() => search("")}>
              <X />
            </button>
          )}
        </div>
        {!spec.commands && (
          <div className="mode-toggle" role="group" aria-label={tr("Протокол подключения")}>
            {(["shell", "files"] as const).map((m) => (
              <button key={m} type="button" aria-pressed={spec.mode === m} onClick={() => changeMode(m)}>
                {protocol(m)}
              </button>
            ))}
          </div>
        )}
        {!spotlight && (
          <div className="list-tools">
            <button
              className="icon"
              title={tr("Фильтры")}
              data-picker-menu
              aria-haspopup="menu"
              aria-expanded={popup?.at === "toolbar"}
              onClick={() => togglePopup("toolbar")}
            >
              <SlidersHorizontal />
            </button>
            <button
              className="icon"
              disabled={!!spec.text}
              title={desc ? tr("По возрастанию") : tr("По убыванию")}
              onClick={() => reverse(!desc)}
            >
              {desc ? <ArrowUpZA /> : <ArrowDownAZ />}
            </button>
            {view !== "known" && (
              <button className="icon" title={grid ? tr("Список") : tr("Сетка")} onClick={toggleLayout}>
                {grid ? <List /> : <LayoutGrid />}
              </button>
            )}
          </div>
        )}
      </div>
      {!p.loaded ? (
        <div className="picker-note">{tr("Загружаем хосты…")}</div>
      ) : showStatus ? (
        <div className="picker-note">
          <Message error={showStatus} />
          {error && (
            <button className="secondary" onClick={() => warn("")}>
              {tr("Закрыть")}
            </button>
          )}
        </div>
      ) : !items.length && !spotlight ? (
        <LibraryEmpty {...p} query={query} clear={() => search("")} />
      ) : !items.length ? (
        <div className="picker-note">{tr("Команда не найдена")}</div>
      ) : (
        <div
          ref={scroll}
          role="listbox"
          aria-label={spec.commands ? tr("Команды поиска") : tr("Хосты и действия")}
          id={listId}
          className={
            "results" +
            (tiles ? " tile-layout" : "") +
            (virtual ? " windowed" : "") +
            (view === "known" ? " details-list" : "")
          }
          onScroll={onScroll}
        >
          {before > 0 && <div role="presentation" style={{ height: before, gridColumn: "1/-1" }} />}
          {items.slice(start, end).map((item, relative) => {
            const i = relative + start;
            const { host: h, command } = item;
            const heading = section(item);
            const first = heading && (i === 0 || section(items[i - 1]!) !== heading);
            const key = keyOf(item, i);
            const chosen = i === pos;
            const detail = h && view === "known" ? p.pins[h.id] : "";
            const meta = h && !group && h.group;
            const explain =
              h &&
              spec.terms.some(
                (t) => t.field === "tag" || !!(t.value && fold(h.tags ?? "").includes(t.value)),
              );
            const Icon = command?.icon;
            const os = h && lookupSystem(systems, h);
            const showSystem =
              os &&
              spec.terms.some(
                ({ field, value, negate }) =>
                  !negate &&
                  (field === "os" ||
                    (field === "any" && value.length >= 3 && fold(os.name).includes(value))),
              );
            const title = h
              ? [endpoint(h), os?.name, h.tags, detail].filter(Boolean).join(" · ")
              : command!.label;
            return (
              <div className="result-group" key={key} role="presentation">
                {first && (
                  <div className="result-heading" aria-hidden>
                    {heading}
                    {spec.text && !!filtered.length && <span>{total}</span>}
                  </div>
                )}
                <div
                  role="option"
                  aria-posinset={i + 1}
                  aria-setsize={total}
                  aria-selected={chosen}
                  aria-label={
                    h ? [h.label, endpoint(h), os?.name].filter(Boolean).join(" · ") : command!.label
                  }
                  className={"result" + (h ? " host-hit" : " command-hit")}
                  id={listId + "-" + i}
                  title={title}
                  ref={chosen ? current : undefined}
                  tabIndex={-1}
                  onMouseDown={(e) => {
                    if (e.button === 0 && !(e.target as Element).closest("code")) e.preventDefault();
                  }}
                  onContextMenu={(e) => {
                    if (h) rightClick(e, h);
                  }}
                  onClick={() => {
                    if (command) invoke(item);
                    else focusRow(i);
                  }}
                  onDoubleClick={() => {
                    if (h) invoke(item);
                  }}
                >
                  {h ? (
                    <>
                      <HostGlyph host={h} />
                      <span className="result-text">
                        <strong>
                          <span>
                            <Highlight text={h.label} spec={spec} />
                          </span>
                          {h.favorite && <Star className="star" aria-label={tr("В избранном")} />}
                        </strong>
                        <small>
                          <Highlight text={endpoint(h)} spec={spec} />
                          {os && showSystem && (
                            <>
                              {" "}
                              · <Highlight text={os.name} spec={spec} />
                            </>
                          )}
                        </small>
                        {detail && (
                          <code
                            className="host-detail"
                            onClick={(e) => e.stopPropagation()}
                            onDoubleClick={(e) => e.stopPropagation()}
                          >
                            {detail}
                          </code>
                        )}
                      </span>
                      {(explain || meta) && (
                        <span className="result-meta">
                          {explain ? <Hash /> : <Folder />}
                          <span>
                            <Highlight text={explain ? (h.tags ?? "") : h.group} spec={spec} />
                          </span>
                        </span>
                      )}
                      <span className="result-end">
                        {chosen && <CornerDownLeft className="enter-arrow" />}
                        <button
                          type="button"
                          tabIndex={chosen ? 0 : -1}
                          className="icon edit-hit"
                          aria-label={tr("Изменить хост {0}", h.label)}
                          title={tr("Изменить хост · {0}+E", cmd)}
                          onClick={(e) => {
                            e.stopPropagation();
                            edit(h);
                          }}
                          onDoubleClick={(e) => e.stopPropagation()}
                        >
                          <Pencil />
                        </button>
                      </span>
                    </>
                  ) : (
                    Icon &&
                    command && (
                      <>
                        <span className="badge">
                          <Icon />
                        </span>
                        <span className="result-text">
                          <strong>{command.label}</strong>
                          {command.detail && <small>{command.detail}</small>}
                        </span>
                        {command.keys && <Keys combo={command.keys} />}
                        {chosen && <CornerDownLeft className="enter-arrow" />}
                      </>
                    )
                  )}
                </div>
              </div>
            );
          })}
          {after > 0 && <div role="presentation" style={{ height: after, gridColumn: "1/-1" }} />}
        </div>
      )}
      <div className="picker-foot">
        <span className="sr-only" aria-live="polite">
          {selectedLabel} {total}
        </span>
        <button
          className="filter-help"
          title={tr("Фильтры и команды")}
          data-picker-menu
          aria-haspopup="menu"
          aria-expanded={popup?.at === "help"}
          onClick={() => togglePopup("help")}
          aria-label={tr("Фильтры и команды")}
        >
          <CircleHelp />
        </button>
        <span className="picker-hint move-hint">
          <Keys combo="↑+↓" />
          {" " + tr("Выбор")}
        </span>
        {canOpen && (
          <button className="picker-hint enter-hint" type="button" onClick={() => invoke(target)}>
            <Keys combo="Enter" />
            {target.host ? tr("Открыть") : tr("Выбрать")}
          </button>
        )}
        {active && (
          <button className="picker-hint edit-hint" onClick={() => edit(active)}>
            <Keys combo={cmd + "+E"} />
            {tr("Изменить")}
          </button>
        )}
        {checking ? (
          <span className="copy-done" role="status">
            <RefreshCw className="spin" />
            {tr("Определяем ОС…")}
          </span>
        ) : copied ? (
          <span className="copy-done" role="status">
            <Check />
            {tr("Скопировано")}
          </span>
        ) : (
          <button
            className="more-actions"
            data-picker-menu
            type="button"
            onClick={() => togglePopup("footer")}
            aria-haspopup="menu"
            aria-expanded={popup?.type === "actions"}
            title={tr("Действия · {0}+Enter", cmd)}
          >
            {tr("Действия")}
            <ChevronDown />
          </button>
        )}
      </div>
      {popup && (
        <PickerMenu
          at={popup.at}
          parent={root}
          actions={popup.type === "filters" ? filters : actions}
          close={(focus) => {
            open(null);
            if (focus) input.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </div>
  );
}
