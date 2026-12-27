import { tr } from "./i18n";
import { invoke } from "./bridge";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeftRight,
  ClipboardPaste,
  Copy,
  CopyPlus,
  Download,
  FilePenLine,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Link2,
  ListChecks,
  Pencil,
  RefreshCw,
  Scissors,
  Trash2,
  Upload,
} from "lucide-react";
import { cmd, mac } from "./Chrome";
import { Modal } from "./Dialogs";
import { PickerMenu, type Action } from "./PickerMenu";
import type { Entry, Folder as Directory } from "./model";
import type { Location } from "./FileTransfers";
import { fileCount, targetPath, type Side } from "./fileSelection";

type Mutation = "create" | "rename" | "move" | "delete";
export type FileCommand =
  Mutation | "copy" | "cut" | "paste" | "pick" | "download" | "path" | "transfer" | "reveal";
export type CommandHandler = (kind: FileCommand, entries: Entry[], child?: string) => void;
export type ContextHit = { at: { x: number; y: number }; entries: Entry[]; returnTo: HTMLElement };
export type FileDialog = { kind: Mutation; side: Side; location: Location; entries: Entry[] };
export type Change =
  | { kind: "create"; name: string }
  | { kind: "rename"; item: Entry; name: string }
  | { kind: "delete"; items: Entry[] }
  | { kind: "move"; items: Entry[]; path: string };

export function FileContext({
  hit,
  location,
  close,
  command,
  open,
  refresh,
  all,
  ready,
}: {
  hit: ContextHit;
  location: Location;
  close: () => void;
  command: CommandHandler;
  open: (entry: Entry) => void;
  refresh: () => void;
  all?: () => void;
  ready: boolean;
}) {
  const [paste, setPaste] = useState(false);
  const { entries, at } = hit;
  const first = entries[0],
    single = entries.length === 1;
  const dir = single && first?.directory ? first.name : undefined;
  const local = location.local;
  useEffect(() => {
    let cancelled = false;
    if (!first || dir)
      void invoke<boolean>("can_paste", { location })
        .then((yes) => {
          if (!cancelled) setPaste(yes);
        })
        .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [hit, location.id, location.dir, location.local]);
  const run = (kind: FileCommand, child?: string) => () => command(kind, entries, child);
  const actions: Action[] = [];
  if (first) {
    if (single && (dir || !local))
      actions.push({
        label: dir ? tr("Открыть папку") : tr("Открыть в редакторе"),
        icon: dir ? FolderOpen : FilePenLine,
        keys: dir ? "Enter" : "F4",
        run: () => open(first),
      });
    if (!dir) {
      actions.push({
        label: tr("Копировать в соседнюю панель"),
        icon: ArrowLeftRight,
        run: run("transfer"),
        disabled: !ready,
      });
      actions.push({
        label: local ? tr("Копировать в папку…") : tr("Скачать в…"),
        icon: Download,
        run: run("download"),
      });
    }
    actions.push({
      label: tr("Вырезать"),
      icon: Scissors,
      keys: cmd + "+X",
      divider: true,
      run: run("cut"),
    });
    if (!dir) actions.push({ label: tr("Копировать"), icon: Copy, keys: cmd + "+C", run: run("copy") });
    if (dir)
      actions.push({
        label: tr("Вставить в папку"),
        icon: ClipboardPaste,
        keys: cmd + "+V",
        run: run("paste", dir),
        disabled: !paste,
      });
    actions.push({
      label: single ? tr("Копировать путь") : tr("Копировать пути"),
      icon: Link2,
      keys: cmd + "+Shift+C",
      run: run("path"),
    });
    if (single)
      actions.push({
        label: tr("Переименовать"),
        icon: Pencil,
        keys: "F2",
        run: run("rename"),
        divider: true,
      });
    actions.push({ label: tr("Переместить в…"), icon: FolderInput, run: run("move"), divider: !single });
    actions.push({
      label: tr("Удалить…"),
      icon: Trash2,
      keys: "Del",
      run: run("delete"),
      danger: true,
      divider: true,
    });
  } else {
    actions.push({
      label: tr("Новая папка"),
      icon: FolderPlus,
      keys: cmd + "+Shift+N",
      run: run("create"),
    });
    if (!local) actions.push({ label: tr("Загрузить с компьютера…"), icon: Upload, run: run("pick") });
    else
      actions.push({
        label: mac ? tr("Открыть в Finder") : tr("Открыть в Проводнике"),
        icon: HardDrive,
        run: run("reveal"),
      });
    actions.push({
      label: tr("Вставить"),
      icon: ClipboardPaste,
      keys: cmd + "+V",
      divider: true,
      disabled: !paste,
      run: run("paste"),
    });
    actions.push({ label: tr("Копировать путь"), icon: Link2, run: run("path") });
    actions.push({
      label: tr("Выбрать все файлы"),
      icon: ListChecks,
      keys: cmd + "+A",
      divider: true,
      run: () => all?.(),
      disabled: !all,
    });
    actions.push({ label: tr("Обновить"), icon: RefreshCw, keys: "F5", run: refresh });
  }
  return createPortal(
    <PickerMenu
      at={at}
      label={first ? (single ? first.name : fileCount(entries.length)) : tr("Текущая папка")}
      actions={actions}
      close={(focus) => {
        close();
        if (focus) hit.returnTo.focus({ preventScroll: true });
      }}
    />,
    hit.returnTo.closest(".app") ?? document.body,
  );
}

const titles = {
  get create() {
    return tr("Новая папка");
  },
  get rename() {
    return tr("Переименовать");
  },
  get move() {
    return tr("Переместить в…");
  },
  get delete() {
    return tr("Удалить безвозвратно?");
  },
};
const labels = {
  get create() {
    return tr("Создать");
  },
  get rename() {
    return tr("Переименовать");
  },
  get move() {
    return tr("Переместить");
  },
  get delete() {
    return tr("Удалить");
  },
};

export function FileChangeDialog({
  request,
  folder,
  title,
  close,
  submit,
}: {
  request: FileDialog;
  folder: Directory;
  title: string;
  close: () => void;
  submit: (value: Change) => void;
}) {
  const { kind, entries, location } = request;
  const first = entries[0];
  const [text, setText] = useState(kind === "rename" ? first!.name : "");
  const field = useRef<HTMLInputElement>(null);
  const deleting = kind === "delete",
    moving = kind === "move";
  const shown = entries.length > 1 ? fileCount(entries.length) : first?.name;
  useLayoutEffect(() => {
    const input = field.current;
    if (!input) return;
    input.focus();
    if (kind === "rename") {
      const dot = first!.name.lastIndexOf(".");
      input.setSelectionRange(0, !first!.directory && dot > 0 ? dot : first!.name.length);
    }
  }, []);
  const invalid =
    !deleting &&
    (!text.trim() ||
      (!moving &&
        ([".", ".."].includes(text) ||
          text.includes("/") ||
          /\p{Cc}/u.test(text) ||
          (location.local && /[\\:*?"<>|]/.test(text)) ||
          (kind === "rename" && text === first?.name))));
  const options = folder.entries.filter((e) => e.directory && e.name !== first?.name);
  const parent = targetPath(location.dir, location.local, "..");
  const value = () => {
    if (kind === "rename") submit({ kind, item: first!, name: text });
    else if (kind === "create") submit({ kind, name: text });
    else if (kind === "move") submit({ kind, items: entries, path: text });
    else submit({ kind, items: entries });
  };
  const Icon = first?.directory ? Folder : first ? CopyPlus : FolderPlus;
  return (
    <Modal title={titles[kind]} close={close}>
      <form
        className="file-change"
        onSubmit={(e) => {
          e.preventDefault();
          if (!invalid) value();
        }}
      >
        <div className="file-change-body">
          <div className="file-change-target">
            <Icon aria-hidden />
            <div>
              <strong title={shown ?? title}>{shown ?? title}</strong>
              <span title={location.dir}>
                {shown ? title + " · " : ""}
                {location.dir}
              </span>
            </div>
          </div>
          {deleting ? (
            <p>
              {tr("В корзину ничего не попадёт.")}{" "}
              {first?.directory
                ? tr("Удалить можно только пустую папку.")
                : tr("Это действие нельзя отменить.")}
            </p>
          ) : (
            <>
              <label>
                {moving ? tr("Папка назначения") : kind === "create" ? tr("Имя папки") : tr("Новое имя")}
                <input
                  ref={field}
                  data-initial-focus
                  value={text}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setText(e.target.value)}
                  placeholder={
                    moving
                      ? tr("Полный или относительный путь")
                      : kind === "create"
                        ? tr("Новая папка")
                        : first?.name
                  }
                />
              </label>
              {moving && (
                <div className="move-options">
                  {parent !== location.dir && (
                    <button type="button" onClick={() => setText(parent)}>
                      <FolderOpen />
                      {tr("Родительская папка")}
                    </button>
                  )}
                  {options.map((e) => (
                    <button
                      type="button"
                      key={e.name}
                      aria-pressed={text === targetPath(location.dir, location.local, e.name)}
                      onClick={() => setText(targetPath(location.dir, location.local, e.name))}
                    >
                      <Folder />
                      <span>{e.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
        <footer>
          <button
            type="button"
            className="secondary"
            data-initial-focus={deleting ? "" : undefined}
            onClick={close}
          >
            {tr("Отмена")}
          </button>
          <button type="submit" className={deleting ? "danger" : "primary"} disabled={invalid}>
            {labels[kind]}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
