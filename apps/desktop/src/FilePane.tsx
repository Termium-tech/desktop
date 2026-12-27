import { tr, formats } from "./i18n";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  FolderOpen,
  FolderInput,
  Upload,
  Search,
  Copy,
  ListChecks,
  Ellipsis,
  File,
  Folder as FolderGlyph,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { fileSize, type Entry, type Folder, type Host } from "./model";
import { FileSource, type ServerPicker } from "./FileSource";
import {
  chooseFiles,
  fileCount,
  targetPath,
  type Drag,
  type Selection,
  type Side,
} from "./fileSelection";
import { cmd } from "./Chrome";
import type { PointerEvent } from "react";
import { FolderAddress, pathParts } from "./FolderAddress";
import { FileContext, type CommandHandler, type ContextHit, type FileCommand } from "./FileCommands";
import type { Location } from "./FileTransfers";
import type { Direction } from "./folderHistory";

const columns = {
  get name() {
    return tr("Имя");
  },
  get modified() {
    return tr("Изменён");
  },
  get size() {
    return tr("Размер");
  },
  get kind() {
    return tr("Тип");
  },
};
type Column = keyof typeof columns;

function kind(entry: Entry) {
  if (entry.directory) return tr("Папка");
  const dot = entry.name.lastIndexOf(".");
  return (dot > 0 && entry.name.slice(dot + 1).toUpperCase()) || tr("Файл");
}

function compare(a: Entry, b: Entry, column: Column) {
  switch (column) {
    case "name":
      return formats().collator.compare(a.name, b.name);
    case "modified":
      return (a.modified ?? -1) - (b.modified ?? -1);
    case "size":
      return a.directory ? 0 : a.size - b.size;
    case "kind":
      return formats().collator.compare(kind(a), kind(b));
  }
}

function FileIcon({ folder = false }: { folder?: boolean }) {
  return folder ? (
    <FolderGlyph className="file-icon folder-icon" aria-hidden />
  ) : (
    <File className="file-icon" aria-hidden />
  );
}

type PaneProps = {
  location: Location;
  command: CommandHandler;
  ready: boolean;
  disconnected?: boolean;
  visible: boolean;
  host?: Host;
  title: string;
  showHidden: boolean;
  data: Folder | null;
  local: boolean;
  busy: boolean;
  load: (child?: string) => void;
  navigate: (path: string) => Promise<void>;
  travel: (direction: Direction) => void;
  side: Side;
  picker?: ServerPicker;
  selected: Selection | null;
  select: (next: Selection | null) => void;
  openFile: (entry: Entry) => void;
  drag: Drag | null;
  startDrag: (e: PointerEvent<HTMLButtonElement>, selection: Selection) => void;
  open: () => void;
};
export function FilePane({
  location,
  command,
  ready,
  disconnected,
  visible,
  host,
  title,
  data,
  local,
  busy,
  load,
  navigate,
  travel,
  side,
  picker,
  selected,
  select,
  openFile,
  drag,
  startDrag,
  open,
  showHidden: defaultHidden,
}: PaneProps) {
  const [filtering, setFiltering] = useState(false);
  const [query, setQuery] = useState("");
  const [showHidden, setShowHidden] = useState(defaultHidden);
  useEffect(() => setShowHidden(defaultHidden), [defaultHidden]);
  const [menu, setMenu] = useState(false);
  const [context, setContext] = useState<ContextHit | null>(null);
  useEffect(() => {
    setContext(null);
  }, [data, busy, visible, drag, disconnected]);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [column, setColumn] = useState<Column>("name");
  const [ascending, setAscending] = useState(true);
  const closeFilter = () => {
    setFiltering(false);
    setQuery("");
  };
  useEffect(() => {
    closeFilter();
  }, [data?.path]);
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [query, column, ascending, showHidden]);
  const sorted = useMemo(() => {
    const rows = data?.entries ?? [];
    if (column === "name" && ascending) return rows;
    return [...rows].sort(
      (a, b) =>
        Number(b.directory) - Number(a.directory) || (ascending ? 1 : -1) * compare(a, b, column),
    );
  }, [data, column, ascending]);
  const filter = query.toLowerCase();
  const entries = sorted.filter(
    (e) => (showHidden || !e.name.startsWith(".")) && e.name.toLowerCase().includes(filter),
  );
  const files = entries.filter((entry) => !entry.directory);
  const names = new Set(selected?.entries.map((e) => e.name));
  const dropping = drag?.over && drag.side === side ? drag : null;
  function showContext(target: HTMLElement, x?: number, y?: number) {
    if (!data || busy || drag || !visible || target.closest(".file-columns,[data-drop-folder='..']"))
      return;
    const row = target.closest<HTMLElement>("[data-entry]");
    const entry = row && entries.find((e) => e.name === row.dataset.entry);
    const hit = entry ? (selected && names.has(entry.name) ? selected.entries : [entry]) : [];
    const returnTo = row ?? list.current!;
    const box = returnTo.getBoundingClientRect();
    const at = x || y ? { x: x ?? 0, y: y ?? 0 } : { x: box.left + 20, y: box.top + 25 };
    setMenu(false);
    select(entry ? { side, entries: hit, anchor: entry.name } : null);
    setContext({ at, entries: hit, returnTo });
  }
  function selectAll() {
    if (files.length) select({ side, entries: files, anchor: files[0]!.name });
  }
  const canGoUp = data && pathParts(data.path, local).items.length > 1;
  const throughHistory = (direction: Direction) => {
    if (!visible || busy || disconnected || drag) return;
    setMenu(false);
    setContext(null);
    travel(direction);
  };
  return (
    <section
      className="file-pane"
      inert={disconnected}
      data-file-side={side}
      data-available={!!data && !busy && !disconnected}
      data-dropping={!!dropping}
      aria-label={title}
      aria-busy={busy}
      onMouseDownCapture={(e) => {
        if (e.button !== 3 && e.button !== 4) return;
        e.preventDefault();
        e.stopPropagation();
        throughHistory(e.button === 3 ? "back" : "forward");
      }}
      onMouseUpCapture={(e) => {
        if (e.button === 3 || e.button === 4) e.preventDefault();
      }}
      onAuxClickCapture={(e) => {
        if (e.button === 3 || e.button === 4) e.preventDefault();
      }}
      onKeyDown={(e) => {
        if (busy || e.defaultPrevented) return;
        const modifier = e.ctrlKey || e.metaKey;
        if (!(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
          if (
            e.key === "BrowserBack" ||
            e.key === "BrowserForward" ||
            (e.altKey && !modifier && (e.key === "ArrowLeft" || e.key === "ArrowRight"))
          ) {
            e.preventDefault();
            if (!e.repeat)
              throughHistory(e.key === "BrowserBack" || e.key === "ArrowLeft" ? "back" : "forward");
            return;
          }
          if (
            !modifier &&
            !e.shiftKey &&
            ((!e.altKey && e.key === "Backspace") || (e.altKey && e.key === "ArrowUp"))
          ) {
            e.preventDefault();
            if (canGoUp && !e.repeat && visible && !disconnected && !drag && !menu && !context)
              load("..");
            return;
          }
          if (data && list.current?.contains(e.target as Node)) {
            if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
              e.preventDefault();
              showContext(e.target as HTMLElement);
              return;
            }
            const name = (e.target as HTMLElement).closest<HTMLElement>("[data-entry]")?.dataset.entry;
            const entry = entries.find((i) => i.name === name);
            const group = entry && !names.has(entry.name) ? [entry] : (selected?.entries ?? []);
            const folder = group.length === 1 && group[0]?.directory ? group[0].name : undefined;
            let action: FileCommand | undefined;
            if (modifier && e.code === "KeyV") action = "paste";
            else if (modifier && e.shiftKey && e.code === "KeyN") action = "create";
            else if (modifier && e.shiftKey && e.code === "KeyC") action = "path";
            else if (group.length) {
              if (e.key === "F2" && group.length === 1) action = "rename";
              else if (e.key === "Delete") action = "delete";
              else if (modifier && e.code === "KeyX") action = "cut";
              else if (modifier && e.code === "KeyC" && !folder) action = "copy";
            }
            if (action) {
              e.preventDefault();
              if (!e.repeat) command(action, group, action === "paste" ? folder : undefined);
              return;
            }
            if (e.key === "F5") {
              e.preventDefault();
              if (!e.repeat) load();
              return;
            }
          }
          if (modifier && e.code === "KeyA") {
            e.preventDefault();
            selectAll();
            return;
          }
          if (selected && e.key === "Escape" && !menu) {
            select(null);
            return;
          }
        }
        if (modifier && e.code === "KeyL") {
          e.preventDefault();
          const field = e.currentTarget.querySelector<HTMLInputElement>(".address-editor input");
          if (field) {
            field.focus();
            field.select();
          } else e.currentTarget.querySelector<HTMLButtonElement>("[data-address-trigger]")?.click();
        }
      }}
    >
      <header className="file-toolbar">
        <FileSource host={host} title={title} busy={busy} picker={picker} />
        {filtering ? (
          <div className="file-filter">
            <Search />
            <input
              autoFocus
              type="search"
              aria-label={tr("Фильтр — {0}", title)}
              placeholder={tr("Фильтр файлов")}
              value={query}
              onChange={(e) => {
                if (selected) select(null);
                setQuery(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") closeFilter();
              }}
            />
            <button className="icon" title={tr("Закрыть фильтр")} onClick={closeFilter}>
              <X />
            </button>
          </div>
        ) : (
          <button
            className="file-tool"
            title={tr("Фильтр")}
            aria-label={tr("Фильтр · {0}", title)}
            onClick={() => setFiltering(true)}
          >
            <Search />
          </button>
        )}
        <div
          className="file-actions"
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setMenu(false);
              trigger.current?.focus();
            }
          }}
        >
          <button
            ref={trigger}
            className="file-tool"
            title={tr("Действия")}
            aria-label={tr("Действия · {0}", title)}
            aria-expanded={menu}
            onClick={() => setMenu(!menu)}
          >
            <Ellipsis />
          </button>
          {menu && (
            <div className="file-menu" onClick={() => setMenu(false)}>
              <button
                disabled={busy}
                onClick={open}
                title={local ? tr("Открыть папку") : tr("В начальную папку")}
              >
                <FolderOpen />
                {local ? tr("Открыть папку") : tr("В начальную папку")}
              </button>
              <button disabled={busy || !files.length} onClick={selectAll}>
                <ListChecks />
                {" " + tr("Выбрать все файлы") + " "}
                <small>{cmd}+A</small>
              </button>
              <button
                disabled={busy}
                title={tr("Файлы и папки, имена которых начинаются с точки")}
                aria-pressed={showHidden}
                onClick={() => {
                  if (showHidden && selected?.entries.some((entry) => entry.name.startsWith(".")))
                    select(null);
                  setShowHidden(!showHidden);
                }}
              >
                {showHidden ? <Eye /> : <EyeOff />}
                {tr("Скрытые файлы")}
                {showHidden && <Check />}
              </button>
            </div>
          )}
        </div>
      </header>
      <FolderAddress
        title={title}
        path={data?.path ?? ""}
        local={local}
        busy={busy}
        refresh={() => load()}
        navigate={navigate}
      />
      <div
        className="file-list"
        ref={list}
        key={data?.path}
        tabIndex={0}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          showContext(e.target as HTMLElement, e.clientX, e.clientY);
        }}
        onClick={(e) => {
          if (
            !busy &&
            (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains("no-files"))
          )
            select(null);
        }}
      >
        <div className="file-columns" role="group" aria-label={tr("Сортировка")}>
          {(Object.keys(columns) as Column[]).map((key) => (
            <button
              key={key}
              className={"file-" + key}
              aria-pressed={column === key}
              title={
                columns[key] +
                (column === key && ascending ? " " + tr("по убыванию") : " " + tr("по возрастанию"))
              }
              onClick={() => {
                setAscending(key !== column || !ascending);
                setColumn(key);
              }}
            >
              <span>{columns[key]}</span>
              {column === key && (ascending ? <ChevronUp /> : <ChevronDown />)}
            </button>
          ))}
        </div>
        {canGoUp && (
          <button
            className="file-entry"
            disabled={busy}
            data-drop-folder=".."
            data-target={dropping?.folder === ".."}
            title={tr("Родительская папка")}
            onClick={() => load("..")}
          >
            <span className="file-name">
              <FileIcon folder />
              ..
            </span>
          </button>
        )}
        {entries.map((entry) => {
          const modified = entry.modified == null ? null : entry.modified * 1000;
          return (
            <button
              key={entry.name}
              className="file-entry"
              data-entry={entry.name}
              data-context={context?.entries.some((item) => item.name === entry.name)}
              data-dotfile={entry.name.startsWith(".")}
              aria-pressed={names.has(entry.name)}
              disabled={busy}
              data-drop-folder={entry.directory ? entry.name : undefined}
              data-target={entry.directory && dropping?.folder === entry.name}
              draggable={false}
              title={
                entry.directory
                  ? entry.name
                  : entry.name +
                    (local
                      ? " " + tr("· Перетащите для отправки")
                      : " " + tr("· Двойной щелчок для редактирования"))
              }
              onPointerDown={(e) => {
                startDrag(
                  e,
                  selected && names.has(entry.name)
                    ? selected
                    : { side, anchor: entry.name, entries: [entry] },
                );
              }}
              onClick={(e) => {
                if (entry.directory) load(entry.name);
                else {
                  // WebKit does not always focus a button on mouse click.
                  e.currentTarget.focus({ preventScroll: true });
                  select(chooseFiles(side, files, selected, entry, e));
                }
              }}
              onDoubleClick={(e) => {
                if (!entry.directory && !local && !e.shiftKey && !e.ctrlKey && !e.metaKey)
                  openFile(entry);
              }}
              onKeyDown={(e) => {
                if (entry.directory) return;
                if ((e.key === "Enter" || e.key === "F4") && !local) {
                  e.preventDefault();
                  openFile(entry);
                } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const next = files[files.indexOf(entry) + (e.key === "ArrowDown" ? 1 : -1)];
                  if (next) {
                    const row = Array.from(
                      list.current!.querySelectorAll<HTMLButtonElement>(
                        ".file-entry[aria-pressed]:not([data-drop-folder])",
                      ),
                    )[files.indexOf(next)];
                    row?.focus();
                    if (!e.ctrlKey && !e.metaKey) select(chooseFiles(side, files, selected, next, e));
                  }
                }
              }}
            >
              <span className="file-name">
                <FileIcon folder={entry.directory} />
                <span>{entry.name}</span>
              </span>
              <span className="file-modified">
                {modified === null ? (
                  "—"
                ) : (
                  <>
                    {formats().date.format(modified)}
                    <span className="file-time">, {formats().time.format(modified)}</span>
                  </>
                )}
              </span>
              <span className="file-size">{entry.directory ? "—" : fileSize(entry.size)}</span>
              <span className="file-kind">{kind(entry)}</span>
            </button>
          );
        })}
        {!busy && !entries.length && (
          <div className="no-files">
            {data ? (
              query || data.entries.length ? (
                tr("Ничего не найдено")
              ) : (
                tr("Папка пуста")
              )
            ) : local ? (
              <button className="secondary" onClick={open}>
                <FolderOpen />
                {tr("Выбрать папку")}
              </button>
            ) : (
              tr("Нет данных")
            )}
          </div>
        )}
      </div>
      {context && data && !busy && visible && (
        <FileContext
          hit={context}
          location={location}
          close={() => setContext(null)}
          command={command}
          ready={ready}
          open={(entry) => (entry.directory ? load(entry.name) : openFile(entry))}
          refresh={() => load()}
          all={files.length ? selectAll : undefined}
        />
      )}
      {dropping && data && (
        <div className="file-drop" data-move={dropping.move} role="status">
          <div>
            <span>{dropping.move ? <FolderInput /> : dropping.external ? <Upload /> : <Copy />}</span>
            <b>
              {dropping.move
                ? tr("Переместить")
                : dropping.external && !local
                  ? tr("Загрузить")
                  : tr("Скопировать")}{" "}
              {dropping.directory
                ? tr("папку")
                : dropping.count
                  ? fileCount(dropping.count)
                  : tr("файлы")}
            </b>
            <small>{title}</small>
            <code>{targetPath(data.path, local, dropping.folder)}</code>
          </div>
        </div>
      )}
    </section>
  );
}
