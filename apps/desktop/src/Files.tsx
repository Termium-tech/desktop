import { tr } from "./i18n";
import { invoke } from "./bridge";
import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  Check,
  File,
  FilePenLine,
  Folder as FolderGlyph,
  FolderInput,
  Files as FilesIcon,
  LoaderCircle,
  PencilLine,
  X,
} from "lucide-react";
import { FolderHistory, type Direction } from "./folderHistory";
import { Connection, type Pending, type Pin } from "./Connection";
import { Message } from "./Dialogs";
import { useFileEdits, FileEdits, type FileJob } from "./FileEdits";
import { FilePane } from "./FilePane";
import { computer } from "./FileSource";
import {
  ConflictDialog,
  TransferProgress,
  useFileTransfers,
  type Location,
  type ExchangeSource,
} from "./FileTransfers";
import { FileChangeDialog, type Change, type FileCommand, type FileDialog } from "./FileCommands";
import {
  fileCount,
  targetPath,
  useExternalDrop,
  useFileDrag,
  type Side,
  type Selection,
} from "./fileSelection";
import {
  fileSize,
  remotePath,
  sortFiles,
  type Entry,
  type Folder,
  type Host,
  type Settings,
} from "./model";
import { defaults } from "./preferences";

export type FileServers = {
  hosts: Host[];
  recent: string[];
  edit: (h: Host) => void;
  connected: (h: Host, remembered: boolean, system: string, verified: Pin) => void;
  onSystem: (profile: Host, os: string, fingerprint?: string) => void;
  tracking: (id: string, changed: boolean | null) => void;
};

type FilesProps = {
  host?: Host;
  disconnected?: boolean;
  servers?: FileServers;
  prefs?: Settings;
  visible?: boolean;
  onReady?: () => void;
  remoteLeft: boolean;
  swap: () => void;
  id: string;
  title: string;
  showHidden: boolean;
  transferState: (id: string, running: boolean) => void;
  reconnect: () => void;
};

type Peer = { id: string; host: Host };

async function remoteFolder(id: string, path: string): Promise<Folder> {
  const data = await invoke<Folder>("remote_folder", { id, path });
  return { path: data.path, entries: sortFiles(data.entries) };
}
async function localFolder(id: string, choose = false, child?: string, path?: string) {
  const data = await invoke<Folder | null>("local_folder", {
    id,
    choose,
    child: child ?? null,
    path: path ?? null,
  });
  return data && { ...data, entries: sortFiles(data.entries) };
}

const closeSession = (id: string) => void invoke("close_session", { id }).catch(() => {});

export default function Files({
  host,
  disconnected,
  servers,
  prefs = defaults,
  visible = true,
  onReady,
  id,
  title,
  transferState,
  reconnect,
  showHidden,
  swap,
  remoteLeft,
}: FilesProps) {
  const [folders, setFolders] = useState<Record<Side, Folder | null>>({ primary: null, other: null });
  const [peer, setPeer] = useState<Peer>();
  const [pending, setPending] = useState<Pending>();
  const owned = useRef(new Set<string>());
  const [busy, setBusy] = useState(tr("Открываем каталоги…"));
  const working = useRef(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selection, select] = useState<Selection | null>(null);
  const [dialog, setDialog] = useState<FileDialog | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const activePane = useRef<Side>("primary");
  const history = useRef({ primary: new FolderHistory(), other: new FolderHistory() });
  // Changing a folder replaces its list and the old focused row. Preserve
  // the pane for the next Ctrl+V without stealing focus from a text field.
  useEffect(() => {
    if (
      !visible ||
      busy ||
      dialog ||
      pending ||
      document.activeElement !== document.body ||
      document.querySelector("dialog[open]")
    )
      return;
    root.current
      ?.querySelector<HTMLElement>('[data-file-side="' + activePane.current + '"] .file-list')
      ?.focus({ preventScroll: true });
  }, [visible, busy, dialog, pending, folders]);
  const connected = !!folders.primary;
  useEffect(() => {
    if (!disconnected) return;
    select((current) => (current?.side === "primary" ? null : current));
    setDialog((current) => (current?.side === "primary" ? null : current));
  }, [disconnected]);
  useEffect(() => {
    if (connected) onReady?.();
  }, [connected, onReady]);
  useEffect(() => {
    if (!showHidden) select((prev) => (prev?.entries.some((e) => e.name.startsWith(".")) ? null : prev));
  }, [showHidden]);

  function choose(next: Selection | null) {
    setError("");
    setNotice("");
    select(next);
  }
  function setFolder(side: Side, data: Folder | null, move?: Direction | "reset") {
    if (move === "reset" || !data) history.current[side] = new FolderHistory();
    if (data) history.current[side].opened(data.path, move === "reset" ? undefined : move);
    setFolders((before) => ({ ...before, [side]: data }));
    select((previous) => (previous?.side === side ? null : previous));
  }
  const connection = (side: Side) => (side === "primary" ? id : peer?.id);
  const location = (side: Side): Location => ({
    id: connection(side) ?? id,
    dir: folders[side]?.path ?? "",
    local: !connection(side),
  });
  const label = (side: Side) => (side === "primary" ? title : (peer?.host.label ?? computer()));

  const run: FileJob = async (message, task, lock = false) => {
    if (working.current) return;
    working.current = true;
    if (lock) transferState(id, true);
    setBusy(message);
    setError("");
    setNotice("");
    try {
      const result = await task();
      if (result) setNotice(result);
    } catch (e) {
      setError(String(e));
    } finally {
      working.current = false;
      setBusy("");
      if (lock) transferState(id, false);
    }
  };

  useEffect(() => {
    void run(tr("Открываем каталоги…"), async () => {
      const results = await Promise.allSettled([
        localFolder(id).then((data) => setFolder("other", data, "reset")),
        remoteFolder(id, ".").then((data) => setFolder("primary", data, "reset")),
      ]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
    });
    return () => {
      for (const session of owned.current) closeSession(session);
      owned.current.clear();
    };
  }, [id]);

  async function load(side: Side, child?: string, home = false) {
    const session = connection(side);
    if (!session) {
      const data = await localFolder(id, home, child);
      if (data) setFolder(side, data);
      return;
    }
    const current = folders[side]?.path ?? ".";
    const path = home ? "." : child ? remotePath(current, child) : current;
    setFolder(side, await remoteFolder(session, path));
  }
  async function navigate(side: Side, path: string, move?: Direction) {
    if (working.current) return;
    working.current = true;
    setBusy(tr("Открываем каталог…"));
    setError("");
    setNotice("");
    try {
      const session = connection(side);
      if (!session) {
        const data = await localFolder(id, false, undefined, path);
        if (data) setFolder(side, data, move);
      } else {
        const current = folders[side]?.path ?? ".";
        const target =
          path === "~"
            ? "."
            : path.startsWith("~/")
              ? "." + path.slice(1)
              : path.startsWith("/")
                ? path
                : current.replace(/\/$/, "") + "/" + path;
        setFolder(side, await remoteFolder(session, target), move);
      }
    } finally {
      working.current = false;
      setBusy("");
    }
  }

  function switchSource(next: Host | null) {
    // Let users select files first and choose the destination server later.
    // Files belonging to the endpoint being replaced must never follow it.
    choose(selection?.side === "primary" ? selection : null);
    if (!next) {
      void run(tr("Открываем локальную папку…"), async () => {
        const data = await localFolder(id);
        setPeer(undefined);
        setFolder("other", data, "reset");
      });
    } else {
      setPending({
        id: "peer-" + crypto.randomUUID(),
        mode: "files",
        profile: next,
        title: next.label,
        oneTime: { current: "" },
      });
    }
  }

  function connectedPeer(
    profile: Host,
    nextId: string,
    remembered: boolean,
    system: string,
    verified?: Pin,
  ) {
    setPending(undefined);
    if (verified) servers?.connected(profile, remembered, system, verified);
    owned.current.add(nextId);
    void run(
      tr("Открываем {0}…", profile.label),
      async () => {
        try {
          const data = await remoteFolder(nextId, ".");
          setPeer({ id: nextId, host: remembered ? { ...profile, hasSecret: true } : profile });
          setFolder("other", data, "reset");
          if (prefs.detectOS && !system)
            void invoke<string>("identify_system", { id: nextId, filesOnly: true })
              .then((os) => {
                if (typeof os === "string" && os) servers?.onSystem(profile, os, verified?.current);
              })
              .catch(() => {});
        } catch (e) {
          if (owned.current.delete(nextId)) closeSession(nextId);
          throw e;
        }
      },
      true,
    );
  }

  const edits = useFileEdits(run, prefs, async (session, dir) => {
    const side = session === id ? "primary" : "other";
    if (connection(side) === session && folders[side]?.path === dir) await load(side);
  });

  // Pending edits keep their original, verified session even when the
  // switchable pane is browsing a different host or the local machine.
  const tracked = JSON.stringify(edits.sources);
  useEffect(() => {
    if (busy) return;
    for (const session of owned.current) {
      if (peer?.id !== session && !edits.sources.includes(session)) {
        owned.current.delete(session);
        closeSession(session);
      }
    }
  }, [peer, tracked, busy]);
  const tracking = servers?.tracking;
  const hasCopies = edits.copies.length > 0;
  const changed = edits.copies.some((c) => c.revision || c.error);
  useEffect(() => {
    if (!tracking || !hasCopies) return;
    tracking(id, changed);
    return () => tracking(id, null);
  }, [id, tracking, hasCopies, changed]);

  function openFile(side: Side, entry: Entry) {
    const session = connection(side);
    const dir = folders[side]?.path;
    if (!session || !dir || working.current) return;
    choose(null);
    edits.open({ id: session, title: label(side), name: entry.name, dir, size: entry.size });
  }
  const transfers = useFileTransfers(id, run, prefs, (side) => load(side), !peer);
  const ready = !disconnected && !!folders.primary && !!folders.other;
  function transfer(files: Selection, folder?: string) {
    if (!ready || working.current || pending || files.entries.some((e) => e.directory)) return;
    choose(null);
    const side = files.side === "primary" ? "other" : "primary";
    transfers.exchange(
      side,
      location(side),
      { kind: "panels", location: location(files.side), items: files.entries },
      folder,
    );
  }

  function change(side: Side, action: Change) {
    if (working.current) return;
    const source = location(side);
    const words = {
      move: tr("Перемещено"),
      rename: tr("Переименовано"),
      create: tr("Папка создана"),
      delete: tr("Удалено"),
    };
    choose(null);
    if (action.kind === "move") {
      transfers.exchange(side, source, action);
      return;
    }
    void run(
      tr("Обновляем папку…"),
      async () => {
        try {
          await invoke("file_action", { location: source, action });
        } catch (error) {
          // A group operation can succeed for only a subset of the items.
          await load(side).catch(() => {});
          throw error;
        }
        await load(side);
        return (
          words[action.kind] + ("items" in action ? " · " + action.items.length : " · " + action.name)
        );
      },
      true,
    );
  }
  function exchange(side: Side, source: ExchangeSource, child?: string) {
    if (working.current || pending || !folders[side] || dialog) return;
    choose(null);
    transfers.exchange(side, location(side), source, child);
  }
  function command(side: Side, kind: FileCommand, entries: Entry[], child?: string) {
    if (working.current || !folders[side] || dialog || pending) return;
    const source = location(side);
    switch (kind) {
      case "create":
      case "move":
      case "delete":
      case "rename":
        setDialog({ side, kind, entries, location: source });
        return;
      case "path": {
        const path = entries.length
          ? entries.map((e) => targetPath(source.dir, source.local, e.name)).join("\n")
          : source.dir;
        void run(tr("Копируем путь…"), async () => {
          await navigator.clipboard.writeText(path);
          select(null);
          return entries.length > 1 ? tr("Пути скопированы") : tr("Путь скопирован");
        });
        return;
      }
      case "copy":
      case "cut": {
        const cut = kind === "cut";
        const list = root.current?.querySelector<HTMLElement>(
          '[data-file-side="' + side + '"] .file-list',
        );
        void run(tr("Подготавливаем выделение…"), async () => {
          await transfers.copy(source, entries, cut);
          select(null);
          return cut
            ? tr("Вырезано · {0} · Вставьте в другую папку этого подключения", entries.length)
            : navigator.userAgent.includes("Windows NT")
              ? tr("Скопировано · {0} · Вставьте в Проводнике или termium", entries.length)
              : tr("Скопировано · {0} · Вставьте в termium", entries.length);
        }).then(() => {
          if (document.activeElement === document.body) list?.focus({ preventScroll: true });
        });
        return;
      }
      case "reveal":
        void run(tr("Открываем папку…"), async () => {
          await invoke("file_action", { location: source, action: { kind: "reveal" } });
        });
        return;
      case "transfer":
        if (entries.length) transfer({ side, entries, anchor: entries[0]!.name });
        return;
      case "paste":
      case "pick":
        exchange(side, { kind }, child);
        return;
      case "download":
        exchange(side, { kind, items: entries });
        return;
    }
  }
  const enabled = visible && !busy && !pending && !dialog;
  const external = useExternalDrop(root, enabled, (side, ticket, folder) =>
    exchange(side, { kind: "drop", ticket }, folder),
  );
  const {
    drag: internal,
    begin,
    skipClick,
  } = useFileDrag(
    root,
    enabled && !external,
    choose,
    transfer,
    (selection, folder) =>
      change(selection.side, {
        kind: "move",
        items: selection.entries,
        path: targetPath(location(selection.side).dir, !connection(selection.side), folder),
      }),
    (selection) => {
      if (working.current) return;
      choose(null);
      transfers.drag(location(selection.side), selection.entries);
    },
  );
  const drag = external ?? internal;
  function travel(side: Side, direction: Direction) {
    if (
      !enabled ||
      drag ||
      (side === "primary" && disconnected) ||
      document.querySelector("dialog[open]")
    )
      return;
    const target = history.current[side].target(direction);
    if (target === undefined) return;
    activePane.current = side;
    void navigate(side, target, direction).catch((err) =>
      setError(tr("Не удалось открыть папку. {0}", String(err))),
    );
  }
  const first = selection?.entries[0];
  const count = selection?.entries.length ?? 0;
  const upload = selection?.side === "other";
  const singleRemote = selection && count === 1 && connection(selection.side);
  const sides: Side[] = remoteLeft ? ["primary", "other"] : ["other", "primary"];
  const clipboard = transfers.clipboard;
  const activeJob = !!(busy || transfers.progress || edits.progress);
  const showingClipboard =
    clipboard && (clipboard.phase === "explorer" || (!activeJob && !selection && !error));
  const showingPrimary = activeJob || !!error || (!!selection && !showingClipboard);
  const showingEdits = !showingPrimary && !showingClipboard && hasCopies;
  const picker = {
    hosts: servers?.hosts ?? [],
    recent: servers?.recent ?? [],
    primary: host,
    choose: switchSource,
  };

  return (
    <div
      className="files"
      ref={root}
      data-dragging={!!drag}
      onFocusCapture={(e) => {
        const side = (e.target as HTMLElement).closest<HTMLElement>("[data-file-side]")?.dataset
          .fileSide;
        if (side === "primary" || side === "other") activePane.current = side;
      }}
      onPointerDownCapture={() => {
        skipClick.current = false;
      }}
      onClickCapture={(e) => {
        if (skipClick.current && e.detail) {
          skipClick.current = false;
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    >
      <div className="file-panes" inert={!!pending} onDragStart={(e) => e.preventDefault()}>
        {sides.map((side) => (
          <FilePane
            key={side === "primary" ? side : (peer?.id ?? side)}
            side={side}
            location={location(side)}
            command={(kind, entries, child) => command(side, kind, entries, child)}
            ready={ready}
            disconnected={side === "primary" && disconnected}
            visible={visible}
            host={side === "primary" ? host : peer?.host}
            title={label(side)}
            showHidden={showHidden}
            data={folders[side]}
            local={!connection(side)}
            busy={!!busy}
            picker={side === "primary" ? undefined : picker}
            load={(child) => void run(tr("Открываем каталог…"), () => load(side, child))}
            navigate={(path) => navigate(side, path)}
            travel={(direction) => travel(side, direction)}
            open={() => void run(tr("Открываем каталог…"), () => load(side, undefined, true))}
            selected={selection?.side === side ? selection : null}
            select={choose}
            openFile={(entry) => openFile(side, entry)}
            drag={drag}
            startDrag={begin}
          />
        ))}
        <button
          className="icon swap-panes"
          title={tr("Поменять панели местами")}
          aria-label={tr("Поменять панели местами")}
          onClick={swap}
          aria-pressed={remoteLeft}
          disabled={!!busy || !!drag}
        >
          <ArrowLeftRight />
        </button>
      </div>
      {visible && transfers.progress?.conflict && (
        <ConflictDialog
          key={transfers.progress.conflict.ticket}
          conflict={transfers.progress.conflict}
          answer={transfers.answer}
          error={transfers.decisionError}
        />
      )}
      <div
        className="file-status"
        aria-label={tr("Операции с файлами")}
        aria-live="polite"
        inert={!!pending}
      >
        {showingClipboard && (
          <div className="file-transfer clipboard-progress">
            {clipboard.phase === "explorer" ? (
              <TransferProgress state={clipboard} cancel={transfers.stopClipboard} />
            ) : (
              <>
                <span className={clipboard.phase === "failed" ? "error" : ""}>
                  {clipboard.phase === "failed"
                    ? tr("Передача в Проводник прервана")
                    : clipboard.phase === "cancelled"
                      ? tr("Передача в Проводник отменена")
                      : tr("Передано в Проводник · {0}", fileCount(clipboard.count))}
                </span>
                <button
                  className="icon"
                  aria-label={tr("Скрыть сообщение")}
                  onClick={transfers.stopClipboard}
                >
                  <X />
                </button>
              </>
            )}
          </div>
        )}
        {showingEdits && <FileEdits edits={edits} busy={!!pending} notice={notice} />}
        {(showingPrimary || (!showingClipboard && !hasCopies && notice)) && (
          <div className="file-transfer">
            {edits.progress ? (
              <TransferProgress state={edits.progress} cancel={edits.cancel} />
            ) : transfers.progress ? (
              <TransferProgress state={transfers.progress} cancel={transfers.cancel} />
            ) : busy ? (
              <>
                <LoaderCircle className="spin" />
                <span>{busy}</span>
              </>
            ) : error ? (
              <>
                <Message error={error} />
                {!connected && !disconnected && (
                  <button className="secondary" onClick={reconnect}>
                    {tr("Подключиться заново")}
                  </button>
                )}
                <button className="icon" title={tr("Скрыть ошибку")} onClick={() => setError("")}>
                  <X />
                </button>
              </>
            ) : selection && first ? (
              <>
                {first.directory ? <FolderGlyph /> : count > 1 ? <FilesIcon /> : <File />}
                <span title={first.name}>
                  {count > 1 ? fileCount(count) : first.name}
                  {!first.directory &&
                    " · " + fileSize(selection.entries.reduce((n, file) => n + file.size, 0))}
                </span>
                {drag ? (
                  <small>{tr("Esc · Отмена")}</small>
                ) : (
                  <>
                    <button
                      className="icon"
                      aria-label={tr("Отмена")}
                      title={tr("Снять выделение")}
                      onClick={() => choose(null)}
                    >
                      <X />
                    </button>
                    {first.directory ? (
                      <button
                        className="secondary"
                        onClick={() => command(selection.side, "rename", selection.entries)}
                      >
                        <PencilLine />
                        {tr("Переименовать")}
                      </button>
                    ) : (
                      singleRemote && (
                        <button
                          className="secondary"
                          title={tr("Открыть локальную копию в редакторе")}
                          onClick={() => openFile(selection.side, first)}
                        >
                          <PencilLine />
                          {tr("Открыть")}
                        </button>
                      )
                    )}
                    {first.directory ? (
                      <button
                        className="primary"
                        onClick={() => command(selection.side, "move", selection.entries)}
                      >
                        <FolderInput />
                        {tr("Переместить")}
                      </button>
                    ) : (
                      <button className="primary" disabled={!ready} onClick={() => transfer(selection)}>
                        {upload === remoteLeft && <ArrowLeft />}
                        {peer ? tr("Копировать") : upload ? tr("Отправить") : tr("Скачать")}
                        {upload !== remoteLeft && <ArrowRight />}
                      </button>
                    )}
                  </>
                )}
              </>
            ) : notice ? (
              <>
                <Check className="transfer-ok" />
                <span title={notice}>{notice}</span>
                <button
                  className="icon"
                  aria-label={tr("Скрыть сообщение")}
                  onClick={() => setNotice("")}
                >
                  <X />
                </button>
              </>
            ) : null}
          </div>
        )}
        {hasCopies && !showingEdits && !activeJob && clipboard?.phase !== "explorer" && (
          <button
            className="icon edit-return"
            title={tr("Открытые файлы")}
            aria-label={tr("Открытые файлы")}
            data-changed={changed}
            onClick={() => {
              if (clipboard) transfers.stopClipboard();
              choose(null);
            }}
          >
            <FilePenLine />
          </button>
        )}
        {disconnected && (
          <div className="file-reconnect" role="status">
            {!showingPrimary && !showingEdits && !showingClipboard && !notice && (
              <span>{tr("Сеанс SFTP завершён")}</span>
            )}
            <button className="secondary" onClick={reconnect}>
              {tr("Подключиться заново")}
            </button>
          </div>
        )}
      </div>
      {dialog && folders[dialog.side] && (
        <FileChangeDialog
          request={dialog}
          title={label(dialog.side)}
          folder={folders[dialog.side]!}
          close={() => setDialog(null)}
          submit={(value) => {
            setDialog(null);
            const current = location(dialog.side);
            if (
              current.id !== dialog.location.id ||
              current.dir !== dialog.location.dir ||
              current.local !== dialog.location.local
            ) {
              setError(tr("Папка изменилась. Выберите объекты ещё раз."));
              return;
            }
            change(dialog.side, value);
          }}
        />
      )}
      {pending && (
        <div
          className="peer-connect"
          onKeyDown={(e) => {
            if (e.key === "Escape") setPending(undefined);
          }}
        >
          <Connection
            pending={pending}
            prefs={prefs}
            active={visible}
            close={() => setPending(undefined)}
            edit={() => {
              setPending(undefined);
              servers?.edit(pending.profile);
            }}
            connected={(nextId, remembered, system, verified) =>
              connectedPeer(pending.profile, nextId, remembered, system, verified)
            }
          />
        </div>
      )}
    </div>
  );
}
