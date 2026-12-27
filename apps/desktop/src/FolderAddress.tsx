import { tr } from "./i18n";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowRight, ArrowUp, Check, Copy, Ellipsis, RefreshCw } from "lucide-react";
import { cmd } from "./Chrome";

type Props = {
  title: string;
  path: string;
  local: boolean;
  busy: boolean;
  refresh: () => void;
  navigate: (path: string) => Promise<void>;
};

// Each ancestor carries the whole destination. For a UNC path, the server and
// share form a single root, and a drive root must include the final backslash.
export function pathParts(path: string, local: boolean) {
  const windows = local && !path.startsWith("/") && path.includes("\\");
  const sep = windows ? "\\" : "/";
  const parts = path.split(sep).filter(Boolean);
  let base = "";
  if (windows)
    base = path.startsWith("\\\\") ? "\\\\" + parts.splice(0, 2).join(sep) + sep : parts.shift() + sep;
  else if (path.startsWith(sep)) base = sep;
  const result = base ? [{ name: base, path: base }] : [];
  for (const name of parts) {
    base = base + (base && !base.endsWith(sep) ? sep : "") + name;
    result.push({ name, path: base });
  }
  return { items: result, sep };
}

export function FolderAddress({ title, path, local, busy, refresh, navigate }: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [copied, setCopied] = useState(false);
  const [parents, showParents] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  const trail = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const expander = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const { items, sep } = pathParts(path, local);
  const editing = draft !== null;
  const start = () => {
    if (busy || editing) return;
    setMessage("");
    showParents(false);
    setDraft(path);
  };
  function cancel() {
    if (pending.current) return;
    setDraft(null);
    setMessage("");
  }
  useEffect(() => {
    setCopied(false);
    setMessage("");
    showParents(false);
    setDraft(null);
  }, [path]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  useLayoutEffect(() => {
    if (editing) {
      input.current?.focus({ preventScroll: true });
      input.current?.select();
      return;
    }
    const el = trail.current;
    if (!el) return;
    const fit = () => {
      el.removeAttribute("data-compact");
      if (el.clientWidth && el.scrollWidth > el.clientWidth + 1)
        el.toggleAttribute("data-compact", true);
      else showParents(false);
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [editing, path]);
  useEffect(() => {
    if (!parents) return;
    function outside(e: Event) {
      if (!bar.current?.contains(e.target as Node)) showParents(false);
    }
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [parents]);
  async function go(value: string) {
    if (busy || pending.current) return;
    showParents(false);
    const target =
      local && value.length >= 2 && value[0] === '"' && value.endsWith('"') ? value.slice(1, -1) : value;
    if (!target.trim()) {
      setMessage(tr("Введите путь к папке"));
      return;
    }
    pending.current = true;
    setMessage("");
    try {
      await navigate(target);
      setDraft(null);
    } catch (e) {
      setMessage(tr("Не удалось открыть папку. {0}", String(e)));
      if (editing) input.current?.focus({ preventScroll: true });
    } finally {
      pending.current = false;
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(path);
      setMessage("");
      setCopied(true);
    } catch {
      setMessage(tr("Не удалось скопировать путь. Проверьте доступ к буферу обмена."));
    }
  }
  const parent = items.at(-2);
  return (
    <>
      <div
        ref={bar}
        className={"file-path" + (editing ? " editing" : "")}
        onClick={(e) => {
          if (e.target === e.currentTarget) start();
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) showParents(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && parents) {
            e.preventDefault();
            showParents(false);
            expander.current?.focus();
          }
        }}
      >
        {!editing && (
          <>
            <button
              className="icon"
              disabled={busy || !parent}
              title={tr("На уровень выше")}
              onClick={() => {
                if (parent) void go(parent.path);
              }}
            >
              <ArrowUp />
            </button>
            <button className="icon" title={tr("Обновить")} disabled={busy} onClick={refresh}>
              <RefreshCw />
            </button>
          </>
        )}
        {editing ? (
          <form
            className="address-editor"
            onSubmit={(e) => {
              e.preventDefault();
              void go(draft);
            }}
          >
            <input
              ref={input}
              aria-label={tr("Путь · {0}", title)}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              autoCapitalize="none"
              value={draft}
              readOnly={busy}
              placeholder={local ? tr("Путь на компьютере") : tr("Путь на сервере")}
              onChange={(e) => {
                setDraft(e.target.value);
                setMessage("");
              }}
              onBlur={(e) => {
                if (!e.currentTarget.form?.contains(e.relatedTarget)) cancel();
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  cancel();
                }
              }}
            />
            <button
              className="icon"
              title={tr("Открыть указанный путь")}
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
            >
              <ArrowRight />
            </button>
          </form>
        ) : (
          <div
            className="file-crumbs"
            ref={trail}
            title={path || undefined}
            onClick={(e) => {
              if (e.target === e.currentTarget) start();
            }}
          >
            {parent && (
              <div className="file-parent-list">
                <button
                  ref={expander}
                  className="icon"
                  title={tr("Родительские папки")}
                  aria-label={tr("Родительские папки · {0}", title)}
                  disabled={busy}
                  aria-expanded={parents}
                  onClick={() => showParents(!parents)}
                >
                  <Ellipsis />
                </button>
                <i>{sep}</i>
              </div>
            )}
            {items.slice(0, -1).map((part, i) => (
              <Fragment key={part.path}>
                <button disabled={busy} onClick={() => void go(part.path)}>
                  <span>{part.name}</span>
                </button>
                {(!part.name.endsWith(sep) || i > 0) && <i>{sep}</i>}
              </Fragment>
            ))}
            <button
              className="path-current"
              data-address-trigger
              aria-label={tr("Ввести путь · {0}", title)}
              aria-current="location"
              disabled={busy}
              onClick={start}
              title={tr("Ввести путь · {0}+L", cmd)}
            >
              <span>{items.at(-1)?.name || tr("Ввести путь")}</span>
            </button>
          </div>
        )}
        <button
          className={"icon copy-path" + (copied ? " copied" : "")}
          aria-label={tr("Скопировать путь · {0}", title)}
          title={copied ? tr("Путь скопирован") : tr("Скопировать путь текущей папки")}
          disabled={!path}
          onMouseDown={(e) => {
            if (editing) e.preventDefault();
          }}
          onClick={() => void copy()}
        >
          {copied ? <Check /> : <Copy />}
        </button>
        {parents && (
          <div className="file-menu parent-popup" aria-label={tr("Переход к папке · {0}", title)}>
            {items
              .slice(0, -1)
              .reverse()
              .map((part) => (
                <button
                  key={part.path}
                  disabled={busy}
                  title={part.path}
                  onClick={() => void go(part.path)}
                >
                  <span>{part.path}</span>
                </button>
              ))}
          </div>
        )}
      </div>
      {copied && (
        <span className="sr-only" role="status">
          {tr("Путь скопирован")}
        </span>
      )}
      {message && (
        <div role="alert" className="address-error" title={message}>
          {message}
        </div>
      )}
    </>
  );
}
