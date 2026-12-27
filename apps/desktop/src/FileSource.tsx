import { tr } from "./i18n";
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Laptop, Search, Server } from "lucide-react";
import { HostGlyph } from "./Glyphs";
import { directMatch, fold, indexHosts, parseQuery, ranked } from "./hostSearch";
import { endpoint, type Host } from "./model";
import { HostSystems, lookupSystem, SystemIcon, useSystem } from "./Systems";

export const computer = () => tr("Этот компьютер");
export type ServerPicker = {
  hosts: Host[];
  recent: string[];
  primary?: Host;
  choose: (host: Host | null) => void;
};

type Props = { host?: Host; title: string; busy: boolean; picker?: ServerPicker };

export function FileSource({ host, title, busy, picker }: Props) {
  const os = useSystem(host);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, show] = useState(false);
  const identity = (
    <>
      <span
        className={
          !host && picker
            ? "file-origin file-origin-local"
            : os
              ? "file-origin file-system tone-" + os.tone
              : "file-origin"
        }
        title={os?.name}
      >
        {!host && picker ? <Laptop /> : os ? <SystemIcon info={os} /> : <Server />}
      </span>
      <strong title={host ? endpoint(host) : title}>{title}</strong>
    </>
  );
  if (!picker) return identity;
  return (
    <div
      className="source-switch"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) show(false);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.preventDefault();
          e.stopPropagation();
          show(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        className="source-trigger"
        type="button"
        ref={trigger}
        title={tr("Выбрать сервер или этот компьютер")}
        disabled={busy}
        aria-label={tr("Выбрать источник · {0}", title)}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => show(!open)}
      >
        {identity}
        <ChevronDown />
      </button>
      {open && !busy && (
        <Picker
          {...picker}
          current={host}
          choose={(next) => {
            show(false);
            trigger.current?.focus();
            if (next || host) picker.choose(next);
          }}
        />
      )}
    </div>
  );
}

function Picker({ current, primary, hosts, recent, choose }: ServerPicker & { current?: Host }) {
  const id = useId();
  const systems = useContext(HostSystems);
  const [query, search] = useState("");
  const [active, setActive] = useState(0);
  const index = useMemo(
    () =>
      indexHosts(
        hosts.filter((h) => !primary?.id || h.id !== primary.id),
        (h) => lookupSystem(systems, h)?.name ?? "",
      ),
    [hosts, primary, systems],
  );
  const spec = parseQuery(query, "files");
  const results: (Host | null)[] = ranked(index, spec, recent);
  const direct = spec.direct;
  if (direct?.username && !results.some((h) => h && directMatch(h, direct))) {
    results.push({ ...direct, label: direct.host });
  }
  if (fold(computer()).includes(fold(query.trim()))) results.unshift(null);
  const selected = Math.min(active, Math.max(0, results.length - 1));
  const optionId = (i: number) => id + "-source-" + i;
  useEffect(() => {
    document.getElementById(optionId(selected))?.scrollIntoView?.({ block: "nearest" });
  }, [selected, query]);
  return (
    <div className="source-options">
      <div className="source-search">
        <Search />
        <input
          autoFocus
          type="text"
          role="combobox"
          aria-label={tr("Поиск сервера")}
          aria-controls={id}
          aria-expanded
          aria-autocomplete="list"
          aria-activedescendant={results.length ? optionId(selected) : undefined}
          value={query}
          placeholder={tr("Сервер или user@host")}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            search(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (!results.length || e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setActive((selected + results.length + (e.key === "ArrowDown" ? 1 : -1)) % results.length);
            } else if (e.key === "Enter") {
              e.preventDefault();
              choose(results[selected]!);
            }
          }}
        />
      </div>
      <div role="listbox" id={id} aria-label={tr("Расположение файлов")}>
        {results.map((h, i) => {
          const chosen = h ? !!current && directMatch(h, current) && h.id === current.id : !current;
          return (
            <button
              role="option"
              key={h?.id ?? "local"}
              id={optionId(i)}
              aria-selected={chosen}
              data-highlight={i === selected}
              tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => setActive(i)}
              onClick={() => choose(h)}
            >
              {h ? (
                <HostGlyph host={h} />
              ) : (
                <span className="badge tone-sky">
                  <Laptop />
                </span>
              )}
              <span>
                <b>{h?.label ?? computer()}</b>
                {h && (
                  <small>
                    {h.id ? "" : tr("Разовый вход ·") + " "}
                    {endpoint(h)}
                  </small>
                )}
              </span>
              {chosen && <Check />}
            </button>
          );
        })}
        {!results.length && (
          <p>{spec.error || tr("Нет совпадений. Введите user@host для разового входа.")}</p>
        )}
      </div>
    </div>
  );
}
