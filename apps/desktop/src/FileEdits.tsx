import { nativeError } from "./bridge";
import { tr } from "./i18n";
import { useEffect, useRef, useState } from "react";
import { Channel, invoke } from "./bridge";
import { ChevronLeft, ChevronRight, CloudUpload, FilePenLine, FolderOpen, X } from "lucide-react";
import { playSuccess, prepareSound } from "./fileSound";
import { remotePath, type Settings } from "./model";

export type FileJob = (
  message: string,
  task: () => Promise<string | void>,
  lock?: boolean,
) => Promise<void>;
type Opened = { editId: string; localPath: string; opened: boolean };
type Source = { id: string; title: string; dir: string; name: string; size: number };
type Status = { editId: string; revision: string | null; error: string | null; size: number };
type Copy = Source & Opened & Status & { deferred?: string; failure?: string };
type Operation = {
  id: string;
  token: string;
  name: string;
  size: number;
  done: number;
  stopping: boolean;
  count: number;
  index: number;
};

export function useFileEdits(
  run: FileJob,
  prefs: Settings,
  afterSave: (id: string, dir: string) => Promise<void>,
) {
  const [copies, setCopies] = useState<Copy[]>([]);
  const [progress, setProgress] = useState<Operation | null>(null);

  async function track<T>(
    source: Source,
    name: string,
    operation: (token: string, channel: Channel<number>) => Promise<T>,
  ) {
    const token = crypto.randomUUID();
    const channel = new Channel<number>((done) => {
      setProgress((state) => (state?.token === token ? { ...state, done } : state));
    });
    setProgress({
      id: source.id,
      token,
      name,
      size: source.size,
      done: 0,
      stopping: false,
      count: 1,
      index: 0,
    });
    try {
      return await operation(token, channel);
    } finally {
      setProgress(null);
    }
  }
  function cancel() {
    if (!progress || progress.stopping) return;
    setProgress({ ...progress, stopping: true });
    void invoke("cancel_transfer", { id: progress.id, token: progress.token }).catch(() => {});
  }
  const sources = [...new Set(copies.map((c) => c.id))];
  const version = useRef(0);
  const watch = JSON.stringify(sources);
  useEffect(() => {
    if (!sources.length) return;
    let cancelled = false;
    let timer: number;
    async function check() {
      const current = version.current;
      await Promise.all(
        sources.map(async (id) => {
          let changes: Status[] = [];
          let unavailable = "";
          try {
            changes = await invoke<Status[]>("check_edits", { id });
          } catch (e) {
            unavailable = String(e);
          }
          if (cancelled || current !== version.current) return;
          setCopies((before) => {
            let modified = false;
            const next = before.map((copy) => {
              if (copy.id !== id) return copy;
              const status = changes.find((entry) => entry.editId === copy.editId);
              const error = unavailable || status?.error || null;
              const revision = status?.revision ?? null;
              if (copy.revision === revision && copy.error === error) return copy;
              modified = true;
              return {
                ...copy,
                revision,
                size: status?.size ?? copy.size,
                error,
                failure: undefined,
                deferred: copy.revision === revision ? copy.deferred : undefined,
              };
            });
            return modified ? next : before;
          });
        }),
      );
      if (!cancelled) timer = window.setTimeout(check, 700);
    }
    void check();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [watch]);

  function update(key: string, patch: Partial<Copy>) {
    setCopies((all) => all.map((c) => (c.editId === key ? { ...c, ...patch } : c)));
  }

  function open(source: Source) {
    const { id, dir, name } = source;
    void run(
      tr("Открываем {0}…", name),
      async () => {
        const result = await track(source, tr("Открываем {0}", name), (token, progress) =>
          invoke<Opened>("open_edit", {
            id,
            request: { dir, name, editor: prefs.fileEditor, token },
            progress,
          }),
        );
        version.current++;
        setCopies((previous) => {
          const old = previous.find((c) => c.editId === result.editId);
          return [
            { revision: null, error: null, ...old, ...source, ...result, deferred: undefined },
            ...previous.filter((c) => c.editId !== result.editId),
          ];
        });
        return result.opened
          ? tr("После сохранения в редакторе подтвердите загрузку на сервер")
          : tr("Локальная копия открыта в папке. Изменения отслеживаются.");
      },
      true,
    );
  }

  function save(copy: Copy) {
    const { id, editId, revision, name, dir } = copy;
    if (!revision) return;
    prepareSound(prefs.transferSound);
    void run(
      tr("Сохраняем {0}…", name),
      async () => {
        try {
          await track(copy, tr("Сохраняем {0}", name), (token, progress) =>
            invoke("save_edit", { id, editId, revision, token, progress }),
          );
        } catch (e) {
          update(editId, { failure: String(e) });
          return;
        }
        version.current++;
        update(editId, { revision: null, deferred: undefined, failure: undefined });
        playSuccess(prefs.transferSound);
        await afterSave(id, dir);
        return tr("Сохранено на {0} · {1}", copy.title, name);
      },
      true,
    );
  }

  function finish(copy: Copy) {
    const { id, editId } = copy;
    void run(
      tr("Завершаем редактирование…"),
      async () => {
        const kept = await invoke<boolean>("finish_edit", { id, editId });
        version.current++;
        setCopies((all) => all.filter((c) => c.editId !== editId));
        return kept
          ? tr("Локальная копия оставлена · {0}", copy.localPath)
          : tr("Редактирование завершено");
      },
      true,
    );
  }

  function reveal({ id, editId }: Copy) {
    void run(tr("Открываем папку…"), () => invoke<void>("reveal_edit", { id, editId }));
  }

  return { sources, copies, save, open, finish, reveal, update, progress, cancel };
}

export function FileEdits({
  edits,
  busy,
  notice,
}: {
  edits: ReturnType<typeof useFileEdits>;
  busy: boolean;
  notice: string;
}) {
  // All editors share a single line. Jump to newly modified files without
  // requiring the user to cycle through copies to find a pending upload.
  const [picked, pick] = useState("");
  const needsSave = (c: Copy) => !!c.revision && c.deferred !== c.revision;
  const newest = edits.copies.find(needsSave);
  useEffect(() => {
    if (newest) pick(newest.editId);
  }, [newest?.editId, newest?.revision]);
  const copies = edits.copies;
  const index = Math.max(
    0,
    copies.findIndex((c) => c.editId === picked),
  );
  const copy = copies[index];
  if (!copy) return null;
  const pending = needsSave(copy);
  const path = remotePath(copy.dir, copy.name);
  const issue = copy.error ? nativeError(copy.error) : copy.failure;
  const detail = pending
    ? tr("Сохранить изменения на сервере?")
    : copy.revision
      ? tr("Есть локальные правки")
      : notice || copy.title + " · " + path;
  function step(delta: number) {
    pick(copies[(index + delta + copies.length) % copies.length]!.editId);
  }
  return (
    <div
      className="file-edit"
      data-pending={pending}
      role={pending ? "alert" : "group"}
      aria-label={copy.name}
    >
      {copies.length > 1 ? (
        <div className="edit-pages" role="group" aria-label={tr("Открытые файлы")}>
          <button className="icon" aria-label={tr("Предыдущий открытый файл")} onClick={() => step(-1)}>
            <ChevronLeft />
          </button>
          <span>
            {index + 1} / {copies.length}
          </span>
          <button className="icon" aria-label={tr("Следующий открытый файл")} onClick={() => step(1)}>
            <ChevronRight />
          </button>
        </div>
      ) : (
        <FilePenLine />
      )}
      <div className="edit-copy">
        <b title={copy.title + " · " + path}>{copy.name}</b>
        {issue ? (
          <p title={issue} role="alert">
            {issue}
          </p>
        ) : (
          <small title={detail}>{detail}</small>
        )}
      </div>
      <button
        className="icon"
        title={tr("Показать в папке · {0}", copy.localPath)}
        aria-label={tr("Показать в папке · {0}", copy.name)}
        disabled={busy}
        onClick={() => edits.reveal(copy)}
      >
        <FolderOpen />
      </button>
      {pending ? (
        <>
          <button
            className="secondary"
            disabled={busy}
            onClick={() => edits.update(copy.editId, { deferred: copy.revision!, failure: undefined })}
          >
            {tr("Позже")}
          </button>
          <button className="primary" disabled={busy || !!copy.error} onClick={() => edits.save(copy)}>
            <CloudUpload />
            {tr("Сохранить на сервер")}
          </button>
        </>
      ) : (
        <>
          <button
            className="secondary"
            disabled={busy}
            onClick={() =>
              copy.revision ? edits.update(copy.editId, { deferred: undefined }) : edits.open(copy)
            }
          >
            {copy.revision ? tr("Сохранить…") : tr("Открыть")}
          </button>
          <button
            className="icon"
            disabled={busy}
            onClick={() => edits.finish(copy)}
            aria-label={tr("Завершить редактирование · {0}", copy.name)}
            title={
              copy.revision || copy.error
                ? tr("Оставить копию на компьютере и завершить редактирование")
                : tr("Завершить редактирование и удалить временную копию")
            }
          >
            <X />
          </button>
        </>
      )}
    </div>
  );
}
