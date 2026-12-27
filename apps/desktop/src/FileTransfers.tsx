import { tr } from "./i18n";
import { Channel, invoke, transferError } from "./bridge";
import { useRef, useState } from "react";
import {
  AlertTriangle,
  CircleStop,
  CopyPlus,
  File,
  Files,
  Folder,
  LoaderCircle,
  Replace,
  SkipForward,
} from "lucide-react";
import { Modal } from "./Dialogs";
import { fileSize, type Entry, type Settings } from "./model";
import type { FileJob } from "./FileEdits";
import { playSuccess, prepareSound } from "./fileSound";
import { fileCount, type Side } from "./fileSelection";

type Conflict = {
  ticket: string;
  name: string;
  duplicateName: string;
  folder?: string;
  identical: boolean;
  canReplace: boolean;
  samePath: boolean;
  directory: boolean;
  sourceSize: number;
  existingSize: number;
};
type Choice = "replace" | "duplicate" | "skip" | "cancel";
const phases = {
  get prepare() {
    return tr("Подготовка");
  },
  get compare() {
    return tr("Сверяем содержимое");
  },
  get verify() {
    return tr("Проверяем файл назначения");
  },
  get waiting() {
    return tr("Ожидаем решения");
  },
  get copy() {
    return tr("Копирование");
  },
  get move() {
    return tr("Перемещение");
  },
  get handoff() {
    return tr("Перетащите в Проводник");
  },
  get explorer() {
    return tr("В Проводник");
  },
  get exported() {
    return tr("Передано в Проводник");
  },
  get failed() {
    return tr("Передача прервана");
  },
  get cancelled() {
    return tr("Передача отменена");
  },
};
type Progress = {
  index: number;
  count: number;
  name: string;
  done: number;
  size: number;
  phase?: keyof typeof phases;
  stopping: boolean;
  conflict?: Conflict;
};
type Event = Omit<Progress, "stopping">;
export type Location = { id: string; dir: string; local: boolean };
export type ExchangeSource =
  | { kind: "paste" | "pick" }
  | { kind: "drop"; ticket: string }
  | { kind: "download"; items: Entry[] }
  | { kind: "panels"; location: Location; items: Entry[] }
  | { kind: "move"; items: Entry[]; path: string };
type Summary = {
  savedName?: string | null;
  count: number;
  sent: number;
  skipped: number;
  moved: boolean;
  stopped: boolean;
  errors: string[];
};
type Job = { token: string; stopped: boolean; releaseDrag?: () => void };

function pending(items: Entry[] = [], phase: Event["phase"] = "prepare"): Progress {
  return {
    phase,
    index: 0,
    count: items.length,
    name: items[0]?.name ?? "",
    done: 0,
    size: items.reduce((sum, e) => sum + e.size, 0),
    stopping: false,
  };
}

export function useFileTransfers(
  id: string,
  run: FileJob,
  prefs: Settings,
  refresh: (side: Side) => Promise<void>,
  localVisible: boolean,
) {
  const sound = prefs.transferSound;
  const active = useRef<Job | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [clipboard, setClipboard] = useState<(Progress & { token: string }) | null>(null);
  const [decisionError, setDecisionError] = useState("");
  const answering = useRef<string | null>(null);

  function cancel() {
    const batch = active.current;
    if (!batch || batch.stopped) return;
    batch.stopped = true;
    setProgress((prev) => prev && { ...prev, conflict: undefined, stopping: true });
    void invoke("cancel_transfer", { id, token: batch.token })
      .then(() => batch.releaseDrag?.())
      .catch((e) => {
        if (active.current !== batch) return;
        batch.stopped = false;
        setProgress((prev) => prev && { ...prev, stopping: false });
        setDecisionError(String(e));
      });
  }

  async function answer(choice: Choice) {
    const conflict = progress?.conflict;
    if (!conflict || answering.current === conflict.ticket) return;
    const batch = active.current;
    answering.current = conflict.ticket;
    setDecisionError("");
    try {
      await invoke("resolve_conflict", { ticket: conflict.ticket, choice });
      setProgress((prev) =>
        prev?.conflict?.ticket === conflict.ticket
          ? { ...prev, conflict: undefined, stopping: choice === "cancel", phase: "prepare" }
          : prev,
      );
    } catch (e) {
      if (batch === active.current) setDecisionError(String(e));
    } finally {
      if (answering.current === conflict.ticket) answering.current = null;
    }
  }

  function begin(items: Entry[] | undefined, phase?: Event["phase"]) {
    prepareSound(sound);
    const batch: Job = { token: crypto.randomUUID(), stopped: false };
    active.current = batch;
    setDecisionError("");
    setProgress(pending(items, phase));
    const progress = new Channel<Event>((value) => {
      if (active.current !== batch || batch.stopped) return;
      if (value.conflict) setDecisionError("");
      setProgress({ ...value, stopping: false });
    });
    return {
      batch,
      progress,
      finish: () => {
        if (active.current !== batch) return;
        active.current = null;
        setProgress(null);
        setDecisionError("");
      },
    };
  }

  function drag(location: Location, items: Entry[]) {
    if (active.current) return;
    void run(
      tr("Передача в Проводник…"),
      async () => {
        const job = begin(items, "handoff");
        try {
          // Once native cancellation is acknowledged the tab no longer needs
          // to wait for an external drop target to return from its drag loop.
          const stopped = new Promise<boolean>((resolve) => {
            job.batch.releaseDrag = () => resolve(false);
          });
          const done = await Promise.race([
            stopped,
            invoke<boolean>("drag_files", {
              location,
              items,
              job: { owner: id, token: job.batch.token },
              progress: job.progress,
            }),
          ]);
          if (!done || job.batch.stopped) return tr("Передача отменена");
          if (!location.local) playSuccess(sound);
          return (
            tr("Передано в Проводник ·") +
            " " +
            fileCount(items.length) +
            (location.local ? " " + tr("· Дальше копированием управляет Windows") : "")
          );
        } finally {
          job.finish();
        }
      },
      true,
    );
  }

  function copy(location: Location, items: Entry[], cut: boolean) {
    const token = crypto.randomUUID();
    // Pasting virtual SFTP files into Explorer may happen long after Ctrl+C.
    // The clipboard job has its own channel and never takes the pane lock.
    const progress = new Channel<Event>((event) => {
      if (event.phase === "exported" || event.phase === "failed" || event.phase === "cancelled") {
        setClipboard((v) => (v?.token === token ? { ...event, token, stopping: false } : v));
        if (event.phase === "exported") playSuccess(sound);
        return;
      }
      setClipboard((v) => ({ ...event, token, stopping: v?.token === token && v.stopping }));
    });
    return invoke("clipboard_files", { location, items, cut, job: { owner: id, token }, progress });
  }

  function stopClipboard() {
    if (!clipboard) return;
    if (clipboard.phase !== "explorer") {
      setClipboard(null);
      return;
    }
    setClipboard({ ...clipboard, stopping: true });
    void invoke("cancel_transfer", { id, token: clipboard.token }).catch(() => setClipboard(clipboard));
  }

  function exchange(side: Side, location: Location, source: ExchangeSource, child?: string) {
    if (active.current) return;
    void run(
      tr("Готовим файлы…"),
      async () => {
        const items = "items" in source ? source.items : undefined;
        const job = begin(items);
        try {
          const summary = await invoke<Summary | null>("exchange_files", {
            request: {
              owner: id,
              token: job.batch.token,
              location,
              child: child ?? null,
              source,
              style: prefs.duplicateStyle,
            },
            progress: job.progress,
          });
          job.finish();
          if (!summary) return;
          const { count, sent, skipped = 0, stopped, moved } = summary;
          const errors = summary.errors.map(transferError);
          if (sent === count && count > 0 && !stopped) playSuccess(sound);
          if (sent) {
            try {
              if (source.kind === "download") {
                if (localVisible) await refresh("other");
              } else if (!child || moved) await refresh(side);
            } catch (e) {
              errors.push(tr("Не удалось обновить папку — {0}", String(e)));
            }
          }
          const label = moved ? tr("Перемещено") : tr("Скопировано");
          const total =
            label +
            " " +
            sent +
            (" " + tr("из") + " ") +
            count +
            (skipped ? " " + tr("· Пропущено {0}", skipped) : "");
          if (errors.length) throw [total, ...errors].join("\n");
          if (stopped) return tr("Остановлено · {0}", total);
          if (skipped) return total;
          if (source.kind === "panels") {
            const bytes = source.items.reduce((sum, file) => sum + file.size, 0);
            return (
              (count === 1
                ? tr("Передан файл {0}", summary.savedName ?? source.items[0]!.name)
                : tr("Скопировано {0}", fileCount(sent))) +
              " · " +
              fileSize(bytes) +
              (child ? " → " + child : "")
            );
          }
          if (summary.savedName) return label + " · " + summary.savedName + (child ? " → " + child : "");
          return (
            label +
            " " +
            (moved ? tr("объектов — {0}", sent) : fileCount(sent)) +
            (child ? " → " + child : "")
          );
        } finally {
          job.finish();
        }
      },
      true,
    );
  }
  return { progress, cancel, exchange, drag, copy, clipboard, stopClipboard, answer, decisionError };
}

export function ConflictDialog({
  conflict,
  answer,
  error,
}: {
  conflict: Conflict;
  answer: (choice: Choice) => void;
  error: string;
}) {
  const { name, duplicateName, identical, canReplace, directory, samePath, existingSize, sourceSize } =
    conflict;
  return (
    <Modal
      title={directory ? tr("Имя папки занято") : tr("Файл уже существует")}
      close={() => answer("cancel")}
    >
      <div className="file-conflict">
        <div className="file-change-target">
          {directory ? <Folder /> : <File />}
          <div>
            <strong title={name}>{name}</strong>
            {conflict.folder && (
              <span className="conflict-folder" title={conflict.folder}>
                {conflict.folder}
              </span>
            )}
            <span>
              {samePath
                ? tr("Источник и назначение совпадают")
                : !canReplace
                  ? tr("Заменить этот объект нельзя")
                  : tr("Новый · {0}     В папке · {1}", fileSize(sourceSize), fileSize(existingSize))}
            </span>
          </div>
        </div>
        {identical && (
          <div role="alert" className="file-identical">
            <AlertTriangle />
            <div>
              <strong>{tr("Файлы одинаковые")}</strong>
              <span>{tr("Имя и хеш содержимого совпадают. Этот файл уже есть в папке.")}</span>
            </div>
          </div>
        )}
        <div className="conflict-choices">
          <button data-initial-focus={identical ? undefined : true} onClick={() => answer("duplicate")}>
            <CopyPlus />
            <div>
              <strong>{tr("Сохранить оба")}</strong>
              <small title={duplicateName}>{duplicateName}</small>
            </div>
          </button>
          {canReplace && (
            <button className="conflict-replace" onClick={() => answer("replace")}>
              <Replace />
              <div>
                <strong>{tr("Заменить")}</strong>
                <small>{tr("Текущая версия в папке будет заменена")}</small>
              </div>
            </button>
          )}
          <button data-initial-focus={identical ? true : undefined} onClick={() => answer("skip")}>
            <SkipForward />
            <div>
              <strong>{tr("Пропустить")}</strong>
              <small>{tr("Оставить всё как есть и продолжить")}</small>
            </div>
          </button>
        </div>
        {error && (
          <span role="alert" className="error">
            {error}
          </span>
        )}
      </div>
      <footer>
        <button className="secondary" onClick={() => answer("cancel")}>
          {tr("Отменить передачу")}
        </button>
      </footer>
    </Modal>
  );
}

export function TransferProgress({ state, cancel }: { state: Progress; cancel: () => void }) {
  const { done, size, count, name, index, stopping, phase } = state;
  const waiting = phase === "handoff" || phase === "prepare" || phase === "waiting";
  const moving = phase === "move";
  const measured = !waiting && size > 0;
  const percent = Math.floor(Math.min(1, done / Math.max(1, size)) * 100);
  const label =
    phase === "copy" && measured && percent === 100 ? tr("Завершаем запись") : phase && phases[phase];
  const text = [label, count > 1 ? index + 1 + (" " + tr("из") + " ") + count : "", name]
    .filter(Boolean)
    .join(" · ");
  return (
    <>
      {measured ? <Files className="transfer-icon" /> : <LoaderCircle className="spin" />}
      <div className="transfer-stats" role="status">
        <div>
          <span title={text}>{stopping ? tr("Останавливаем…") : text}</span>
          <small>
            {phase === "handoff" ? (
              tr("Esc · Отмена")
            ) : measured ? (
              <>
                {!moving && (
                  <>
                    {fileSize(Math.min(done, size))} / {fileSize(size)} ·{" "}
                  </>
                )}
                <b>{percent}%</b>
              </>
            ) : size > 0 ? (
              fileSize(size)
            ) : (
              ""
            )}
          </small>
        </div>
        <progress
          aria-label={tr("Передача файлов")}
          max={size || 1}
          value={measured ? Math.min(done, size) : undefined}
        />
      </div>
      <button className="secondary" disabled={stopping} onClick={cancel}>
        <CircleStop />
        {tr("Остановить")}
      </button>
    </>
  );
}
