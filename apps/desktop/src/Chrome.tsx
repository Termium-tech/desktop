import { tr } from "./i18n";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@tauri-apps/api/core";
import {
  ArrowLeftRight,
  ChevronDown,
  ChevronRight,
  Clock3,
  Copy,
  Fingerprint,
  Folder,
  Folders,
  HardDrive,
  KeyRound,
  ListFilter,
  LoaderCircle,
  Minus,
  PanelLeft,
  Plus,
  Search,
  Server,
  Settings,
  Square,
  SquarePen,
  SquareTerminal,
  Star,
  Terminal,
  X,
  type LucideIcon,
} from "lucide-react";
import { endpoint, type Session, type Settings as Preferences } from "./model";
import { viewTitles, type View } from "./hostSearch";
import { Brand } from "./Glyphs";
import { HostSystems, lookupSystem, SystemIcon } from "./Systems";

export const mac = navigator.platform.startsWith("Mac");
export const cmd = mac ? "⌘" : "Ctrl";

export function Keys({ combo }: { combo: string }) {
  return (
    <span className="keycaps" aria-hidden>
      {combo.split("+").map((key, i) => (
        <kbd key={i}>{key === "Enter" ? "↵" : key === "Shift" ? "⇧" : key}</kbd>
      ))}
    </span>
  );
}
function WindowControls({ busy }: { busy: boolean }) {
  const [max, setMax] = useState(false);
  const native = isTauri() && navigator.userAgent.includes("Windows NT");
  useEffect(() => {
    if (!native) return;
    const update = () => {
      void getCurrentWindow().isMaximized().then(setMax);
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [native]);
  if (!native) return null;
  return (
    <div className="window-controls">
      <button title={tr("Свернуть")} onClick={() => void getCurrentWindow().minimize()}>
        <Minus />
      </button>
      <button
        title={max ? tr("Восстановить") : tr("Развернуть")}
        onClick={() => void getCurrentWindow().toggleMaximize()}
      >
        {max ? <Copy /> : <Square />}
      </button>
      <button
        className="quit"
        title={busy ? tr("Дождитесь завершения передачи") : tr("Закрыть окно")}
        disabled={busy}
        onClick={() => void getCurrentWindow().close()}
      >
        <X />
      </button>
    </div>
  );
}

export const views: Record<View, LucideIcon> = {
  search: Search,
  all: Server,
  groups: Folders,
  history: Clock3,
  known: Fingerprint,
  keys: KeyRound,
  favorites: Star,
};
type SidebarProps = {
  prefs: Preferences;
  account: ReactNode;
  tabs: Session[];
  active: string;
  view: View;
  group: string;
  groups: string[];
  hostCount: number;
  transfers: Set<string>;
  edits: Map<string, boolean>;
  toggle: () => void;
  openTab: (id: string) => void;
  closeTab: (id: string) => void;
  openSettings: () => void;
  navigate: (view: View, group?: string) => void;
  newSession: () => void;
  local: () => void;
  create: () => void;
};

function NavItem({
  icon: Icon,
  label,
  active,
  click,
  children,
  shortcut,
  title,
}: {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  click: () => void;
  children?: ReactNode;
  shortcut?: string;
  title?: string;
}) {
  return (
    <button
      className="side-item"
      title={title || (shortcut ? label + " · " + shortcut : label)}
      aria-label={label}
      aria-current={active ? "page" : undefined}
      onClick={click}
    >
      <Icon />
      <span>{label}</span>
      {shortcut && <Keys combo={shortcut} />}
      {children}
    </button>
  );
}

export function Sidebar({
  prefs,
  account,
  tabs,
  active,
  view,
  group,
  groups,
  hostCount,
  transfers,
  edits,
  toggle,
  openTab,
  closeTab,
  openSettings,
  navigate,
  newSession,
  local,
  create,
}: SidebarProps) {
  const systems = useContext(HostSystems);
  const selected = useRef<HTMLButtonElement>(null);
  const [expanded, expand] = useState(false);
  const folded = prefs.compactSidebar;
  useEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);
  useEffect(() => {
    if (group) expand(true);
  }, [group]);
  function item(page: View) {
    return (
      <NavItem
        key={page}
        icon={views[page]}
        label={viewTitles[page]}
        active={!active && view === page && !group}
        click={() => navigate(page)}
      >
        {page === "all" && hostCount > 0 && <small>{hostCount}</small>}
      </NavItem>
    );
  }
  return (
    <aside className={"sidebar" + (folded ? " folded" : "")} aria-label={tr("Боковая панель")}>
      <div className="brand-line" data-tauri-drag-region>
        <button title={tr("На главную")} className="brand-home" onClick={() => navigate("search")}>
          <Brand />
          <span>termium</span>
        </button>
        <button
          className="icon"
          title={folded ? tr("Развернуть панель") : tr("Свернуть панель")}
          onClick={toggle}
        >
          <PanelLeft />
        </button>
      </div>
      <div className="rail-scroll">
        <nav className="rail-nav" aria-label={tr("Подключения")}>
          <NavItem
            icon={SquarePen}
            label={tr("Новый хост")}
            click={create}
            shortcut={prefs.hostShortcut}
          />
          <NavItem
            icon={Search}
            label={tr("Поиск")}
            active={view === "search" && !active}
            click={() => (active || view === "search" ? newSession() : navigate("search"))}
            shortcut={prefs.quickShortcut}
          />
          <NavItem
            icon={SquareTerminal}
            label={tr("Локальный терминал")}
            click={local}
            shortcut={prefs.localShortcut}
          />
        </nav>
        {!!tabs.length && (
          <nav aria-label={tr("Сеансы")} className="rail-nav live-tabs">
            <div className="rail-title">
              {tr("Сеансы")}{" "}
              <button title={tr("Новое подключение")} className="icon" onClick={newSession}>
                <Plus />
              </button>
            </div>
            {tabs.map((t) => {
              const connecting = t.id.startsWith("pending-");
              const os = lookupSystem(systems, t.profile, t.system);
              const mode = t.mode === "files" ? "SFTP" : "SSH";
              const tabLabel = t.profile ? t.title + " · " + mode : t.title;
              const Badge = t.mode === "files" ? Folder : Terminal;
              return (
                <div
                  key={t.id}
                  className={"live-tab" + (t.id === active ? " current" : "")}
                  data-ended={t.ended || undefined}
                >
                  <button
                    ref={t.id === active ? selected : null}
                    className="side-item"
                    aria-label={t.ended ? tr("{0} · Сеанс завершён", tabLabel) : tabLabel}
                    aria-current={t.id === active ? "page" : undefined}
                    title={[
                      t.title,
                      t.profile ? endpoint(t.profile) : "",
                      os?.name,
                      t.profile ? mode : "",
                      t.ended ? tr("Сеанс завершён") : "",
                      transfers.has(t.id) ? tr("Передача файлов") : "",
                      edits.get(t.id) ? tr("Есть локальные правки") : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    onClick={() => openTab(t.id)}
                  >
                    {t.profile ? (
                      <span className="session-mark" data-mode={t.mode}>
                        {os ? <SystemIcon info={os} /> : <Server />}
                        <i className="session-badge" aria-hidden="true">
                          {connecting ? <LoaderCircle className="spin" /> : <Badge />}
                        </i>
                      </span>
                    ) : (
                      <SquareTerminal />
                    )}
                    <span className="tab-label">{t.title}</span>
                    {transfers.has(t.id) && <ArrowLeftRight className="transfer-indicator" />}
                    {edits.get(t.id) && (
                      <i className="unsent-dot" aria-label={tr("Есть локальные правки")} />
                    )}
                  </button>
                  <button
                    className="icon end-session"
                    aria-label={tr("Закрыть {0}", tabLabel)}
                    title={
                      transfers.has(t.id)
                        ? tr("Дождитесь завершения передачи")
                        : t.ended
                          ? tr("Закрыть вкладку")
                          : tr("Закрыть сеанс")
                    }
                    disabled={transfers.has(t.id)}
                    onClick={() => closeTab(t.id)}
                  >
                    <X />
                  </button>
                </div>
              );
            })}
          </nav>
        )}
        <nav className="rail-nav" aria-label={tr("Хранилище")}>
          <div className="rail-title">{tr("Хранилище")}</div>
          {item("all")}
          {item("favorites")}
          <div className="group-nav">
            <NavItem
              icon={Folders}
              label={tr("Группы")}
              active={!active && view === "groups" && !group}
              click={() => {
                navigate("groups");
                expand(true);
              }}
            />
            {!!groups.length && !folded && (
              <button
                title={expanded ? tr("Скрыть группы") : tr("Показать группы")}
                className="icon"
                aria-expanded={expanded}
                onClick={() => expand(!expanded)}
              >
                {expanded ? <ChevronDown /> : <ChevronRight />}
              </button>
            )}
          </div>
          {expanded && !folded && !!groups.length && (
            <div className="nested-nav">
              {groups.map((g) => (
                <NavItem
                  key={g}
                  icon={Folder}
                  label={g}
                  active={!active && group === g}
                  click={() => navigate("groups", g)}
                />
              ))}
            </div>
          )}
          {(["keys", "known", "history"] as const).map(item)}
        </nav>
      </div>
      <div className="rail-foot">
        <NavItem
          icon={Settings}
          label={tr("Настройки")}
          title={tr("Настройки termium")}
          shortcut={prefs.settingsShortcut}
          click={openSettings}
        />
        {account}
      </div>
    </aside>
  );
}

type FrameProps = {
  active?: Session;
  changed?: boolean;
  busy: boolean;
  running: boolean;
  switchMode: (files: boolean) => void;
  find: () => void;
  search: () => void;
  close: () => void;
  prefs: Preferences;
};
export function Frame({
  active: t,
  busy,
  running,
  changed,
  switchMode,
  find,
  search,
  close,
  prefs,
}: FrameProps) {
  const os = lookupSystem(useContext(HostSystems), t?.profile, t?.system);
  const connecting = t?.id.startsWith("pending-");
  const files = t?.mode === "files";
  return (
    <header className={"frame" + (t ? " session-frame" : "")} data-tauri-drag-region>
      {t && (
        <>
          <div
            className="session-identity"
            data-ended={t.ended || undefined}
            title={t.ended ? tr("Сеанс завершён") : undefined}
            data-tauri-drag-region
          >
            {os ? <SystemIcon info={os} /> : t.profile ? <Server /> : <HardDrive />}
            <strong>{t.title}</strong>
            {t.profile && (
              <span>
                {endpoint(t.profile)}
                {os ? " · " + os.name : ""}
              </span>
            )}
          </div>
          {!connecting && t.profile && (
            <div className="mode-toggle" role="group" aria-label={tr("Режим сеанса")}>
              <button
                aria-label={tr("Терминал")}
                aria-pressed={!files}
                onClick={() => switchMode(false)}
                title={tr("Терминал")}
              >
                <Terminal />
                <span>{tr("Терминал")}</span>
              </button>
              <button
                aria-label="SFTP"
                aria-pressed={files}
                onClick={() => switchMode(true)}
                title="SFTP"
              >
                <Folder />
                <span>SFTP</span>
                {changed && <i className="unsent-dot" title={tr("Есть локальные правки")} />}
              </button>
            </div>
          )}
          <div className="session-tools">
            {!connecting && !files && (
              <button
                className="icon"
                title={tr("Поиск в терминале · {0}", prefs.findShortcut)}
                onClick={find}
              >
                <ListFilter />
              </button>
            )}
            <button
              className="icon"
              title={tr("Поиск хостов · {0}", prefs.quickShortcut)}
              onClick={search}
            >
              <Search />
            </button>
            <button
              className="icon"
              title={running ? tr("Дождитесь завершения передачи") : tr("Закрыть вкладку")}
              onClick={close}
              disabled={running}
            >
              <X />
            </button>
          </div>
        </>
      )}
      <WindowControls busy={busy} />
    </header>
  );
}
