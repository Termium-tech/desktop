import { tr } from "./i18n";
import { invoke, isTauri } from "./bridge";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Folder, Plus, Search, X } from "lucide-react";
import { LibraryEmpty } from "./LibraryEmpty";
import { Message } from "./Dialogs";
import { TerminalMark } from "./Glyphs";
import { byName, fold, viewTitles, type View } from "./hostSearch";
import type { ConnectionMode, Host, Session, Settings } from "./model";
import { HostPicker } from "./HostPicker";

export type VaultProps = {
  hosts: Host[];
  view: View;
  group: string;
  loaded: boolean;
  recent: string[];
  prefs: Settings;
  sessions: Session[];
  focus: number;
  navigate: (view: View, group?: string) => void;
  activate: (id: string) => void;
  quick: (host: Host, mode: ConnectionMode) => void;
  local: () => void;
  create: (profile?: Host) => void;
  settings: (section?: "logs") => void;
  connect: (host: Host, mode: ConnectionMode) => void;
  edit: (host: Host) => void;
  favorite: (host: Host) => Promise<void>;
  refreshSystem?: (host: Host) => Promise<void>;
  dismiss?: () => void;
};

function LauncherDialog({ children, dismiss }: { children: ReactNode; dismiss: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showModal();
    el.querySelector("input")?.focus({ preventScroll: true });
    return () => el.close?.();
  }, []);
  return (
    <dialog
      className="launcher-dialog"
      aria-label={tr("Быстрый поиск")}
      ref={ref}
      onClick={(e) => {
        if (e.target === e.currentTarget) dismiss();
      }}
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
    >
      {children}
    </dialog>
  );
}

function Groups(p: VaultProps) {
  const [query, search] = useState("");
  const items = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { group } of p.hosts) if (group) counts.set(group, (counts.get(group) ?? 0) + 1);
    return [...counts].sort(([a], [b]) => byName(a, b));
  }, [p.hosts]);
  const groups = items.filter(([g]) => fold(g).includes(fold(query.trim())));
  return (
    <>
      <div className="library-tools">
        <label className="library-filter">
          <Search />
          <input
            placeholder={tr("Поиск групп")}
            aria-label={tr("Поиск групп")}
            value={query}
            onChange={(e) => search(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") search("");
              if (e.key === "Enter" && groups[0]) p.navigate("groups", groups[0][0]);
            }}
          />
          {query && (
            <button className="icon" title={tr("Очистить")} onClick={() => search("")}>
              <X />
            </button>
          )}
        </label>
      </div>
      {groups.length ? (
        <div className="group-browser">
          {groups.map(([group, n]) => (
            <button key={group} onClick={() => p.navigate("groups", group)}>
              <Folder />
              <span>{group}</span>
              <small>{n}</small>
              <ChevronRight />
            </button>
          ))}
        </div>
      ) : (
        <LibraryEmpty {...p} query={query} clear={() => search("")} />
      )}
    </>
  );
}

export function Vault(p: VaultProps) {
  const { hosts, view, group, dismiss } = p;
  const [pins, setPins] = useState<Record<string, string>>({});
  const [error, warn] = useState("");
  useEffect(() => {
    if (view !== "known" || !isTauri()) return;
    let live = true;
    warn("");
    void invoke<Record<string, string>>("known_hosts")
      .then((r) => {
        if (live) setPins(r);
      })
      .catch((e) => {
        if (live) warn(String(e));
      });
    return () => {
      live = false;
    };
  }, [view, hosts]);
  const filtered = useMemo(() => {
    if (view === "search" || view === "all") return hosts;
    const recent = new Set(p.recent);
    return hosts.filter((h) => {
      switch (view) {
        case "groups":
          return group === h.group;
        case "favorites":
          return h.favorite;
        case "history":
          return recent.has(h.id);
        case "known":
          return !!pins[h.id];
      }
    });
  }, [hosts, view, group, p.recent, pins]);

  const picker = <HostPicker {...p} hosts={filtered} pins={pins} />;
  if (dismiss) return <LauncherDialog dismiss={dismiss}>{picker}</LauncherDialog>;
  if (view === "search")
    return (
      <div className={"home" + (p.loaded && hosts.length <= 3 ? " few" : "")}>
        <div className="launchpad">
          <div className="greeting">
            <TerminalMark />
            <h1>{tr("Куда подключимся?")}</h1>
          </div>
          {picker}
        </div>
      </div>
    );
  return (
    <div className="library">
      <header className="library-heading">
        <h1>
          {group ? (
            <>
              <button onClick={() => p.navigate("groups")}>{tr("Группы")}</button>
              <ChevronRight />
              <span title={group}>{group}</span>
            </>
          ) : (
            viewTitles[view]
          )}
        </h1>
        <button className="primary" onClick={() => p.create()}>
          <Plus />
          {tr("Добавить хост")}
        </button>
      </header>
      <Message error={error} />
      {view === "groups" && !group ? <Groups {...p} /> : picker}
    </div>
  );
}
