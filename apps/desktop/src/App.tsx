import { tr, locale } from "./i18n";
import { appTheme, isUserId, themeStyle } from "./themes";
import { invoke, isTauri } from "./bridge";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Frame, Sidebar, mac } from "./Chrome";
import { HostDialog, Message, Modal } from "./Dialogs";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Connection, type Pending, type Pin } from "./Connection";
import { isTerminalControl, readSettings, writeSettings, shortcutMatches, uiScale } from "./preferences";
import { HostSystems, systemKey } from "./Systems";
import { SystemRefresh } from "./SystemRefresh";
import { TextActions } from "./TextActions";
import { useCloud, Account, AccountBadge, syncLabel } from "./Account";
import type { KeyAction } from "./KeyLibrary";
import {
  emptyHost,
  nativeHost,
  sameLogin,
  type ConnectionMode,
  type Host,
  type Session,
  type Settings,
} from "./model";
import { Vault, type VaultProps } from "./Vault";
import type { View } from "./hostSearch";
import { Workspace } from "./Workspace";

const SettingsPage = lazy(async () => ({ default: (await import("./SettingsPage")).SettingsPage }));
const KeyLibrary = lazy(async () => ({ default: (await import("./KeyLibrary")).KeyLibrary }));

type Dialog =
  | { type: "key"; action: KeyAction }
  | { type: "edit"; host: Host; quick: boolean; mode?: ConnectionMode; fromSearch?: boolean }
  | { type: "palette" }
  | { type: "close"; id: string }
  | { type: "exit" }
  | { type: "delete"; host: Host }
  | { type: "settings"; section?: "logs" };

const localName = () => (mac ? tr("Локальный терминал") : "PowerShell");
const desktopRequired = () => tr("Для подключения запустите приложение termium на компьютере.");

export function App() {
  const [hosts, setHosts] = useState<Host[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [view, setView] = useState<View>("search");
  const [group, setGroup] = useState("");
  const [focus, focusSearch] = useState(0);
  const [issue, setIssue] = useState("");
  const [modal, show] = useState<Dialog | null>(null);
  const [prefs, setPrefs] = useState(readSettings);
  // Keep the user's session order even when connections finish out of order.
  const [sessions, setSessions] = useState<(Session | Pending)[]>([]);
  const pending = sessions.filter((s): s is Pending => "oneTime" in s);
  const tabs = sessions.filter((s) => !("oneTime" in s));
  const setSessionEnded = useCallback((id: string, ended: boolean) => {
    setSessions((list) => list.map((s) => (s.id === id && !!s.ended !== ended ? { ...s, ended } : s)));
  }, []);
  function update(p: Settings) {
    setPrefs(p);
    try {
      writeSettings(p);
    } catch {
      setIssue(tr("Настройки действуют до выхода. Не удалось сохранить их на этом устройстве."));
    }
    if (!p.logHistory) setRecent([]);
  }
  useEffect(() => {
    if (isTauri())
      void getCurrentWebview()
        .setZoom(uiScale[prefs.uiSize])
        .catch(() => setIssue(tr("Не удалось изменить размер интерфейса.")));
  }, [prefs.uiSize]);
  const [storedSystems, setStoredSystems] = useState<Record<string, string>>({});
  const [liveSystems, setLiveSystems] = useState<Record<string, { os?: string; fingerprint?: string }>>(
    {},
  );
  const systems = useMemo(() => {
    if (!prefs.detectOS) return {};
    const result = { ...storedSystems };
    for (const [key, live] of Object.entries(liveSystems)) {
      if (live.os !== undefined) result[key] = live.os;
    }
    return result;
  }, [storedSystems, liveSystems, prefs.detectOS]);
  const onSystem = useCallback((profile: Host, os: string, fingerprint?: string) => {
    const key = systemKey(profile);
    if (!os) return;
    setLiveSystems((prev) => {
      const current = prev[key];
      // Don't let a late background check from a replaced server win.
      if (fingerprint && current?.fingerprint && fingerprint !== current.fingerprint) return prev;
      return current?.os === os ? prev : { ...prev, [key]: { ...current, os } };
    });
  }, []);
  async function refreshSystem(profile: Host) {
    if (!prefs.detectOS) update({ ...prefs, detectOS: true });
    const os = await invoke<string>("refresh_profile_system", {
      profile: nativeHost(profile),
      postQuantum: prefs.postQuantum,
    });
    if (!os) throw new Error(tr("Система не определена"));
    onSystem(profile, os);
  }
  useEffect(() => {
    if (!isTauri() || !prefs.detectOS || !hosts.length) return;
    let live = true;
    void invoke<Record<string, string>>("known_systems")
      .then((os) => {
        if (live) {
          const known: Record<string, string> = {};
          for (const host of hosts) if (os[host.id]) known[systemKey(host)] = os[host.id]!;
          setStoredSystems(known);
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [hosts, prefs.detectOS]);
  const [transfers, setTransfers] = useState<Set<string>>(() => new Set());
  const [editing, setEditing] = useState<Map<string, boolean>>(() => new Map());
  const trackEdits = useCallback((id: string, changed: boolean | null) => {
    setEditing((before) => {
      const after = new Map(before);
      if (changed === null) after.delete(id);
      else after.set(id, changed);
      return after;
    });
  }, []);
  const guard = transfers.size ? "transfer" : editing.size ? "editing" : "";
  useEffect(() => {
    if (!isTauri() || !guard) return;
    let active = true;
    const handler = getCurrentWindow()
      .onCloseRequested((event) => {
        event.preventDefault();
        if (!active) return;
        if (guard === "transfer") setIssue(tr("Дождитесь окончания передачи или остановите её в SFTP."));
        else show({ type: "exit" });
      })
      .catch(() => undefined);
    return () => {
      active = false;
      void handler.then((remove) => remove?.()).catch(() => {});
    };
  }, [guard]);
  const [active, activate] = useState("");
  const [recent, setRecent] = useState<string[]>([]);
  const [findIn, setFindIn] = useState("");
  const [busy, setBusy] = useState(false);
  const close = () => show(null);
  const openSettings = () => show({ type: "settings" });
  // The sidebar and command picker only receive display metadata.
  const allTabs = sessions.map(({ id, profile, mode, title, fingerprint, system, ended }) => {
    const pin = profile && liveSystems[systemKey(profile)]?.fingerprint;
    const older = prefs.detectOS && pin && fingerprint && fingerprint !== pin;
    return { id, profile, mode, title, ended, system: older ? (system ?? "") : undefined };
  });
  const activeTab = allTabs.find((t) => t.id === active);
  const closing = modal?.type === "close" ? allTabs.find((t) => t.id === modal.id) : undefined;
  // A process can exit while the confirmation dialog is open.
  useEffect(() => {
    if (closing?.ended && !editing.has(closing.id)) show(null);
  }, [closing?.id, closing?.ended, editing]);

  const reload = () =>
    invoke<Host[]>("hosts")
      .then((next) => setHosts(next))
      .catch((e) => setIssue(String(e)));
  const cloud = useCloud(
    reload,
    modal?.type === "edit" || modal?.type === "delete" || modal?.type === "key",
  );
  useEffect(() => {
    if (!isTauri()) {
      setLoaded(true);
      return;
    }
    invoke<Host[]>("hosts")
      .then(setHosts)
      .catch((e) => setIssue(String(e)))
      .finally(() => setLoaded(true));
  }, []);
  const groups = useMemo(
    () =>
      [...new Set(hosts.map((p) => p.group).filter(Boolean))].sort((a, b) =>
        a.localeCompare(b, locale()),
      ),
    [hosts],
  );
  function openView(page: View, category = "") {
    activate("");
    setView(page);
    setGroup(category);
    setIssue("");
    close();
    if (page === "search") focusSearch((n) => n + 1);
  }
  function newSession() {
    if (modal?.type === "palette") focusSearch((n) => n + 1);
    else if (active || view !== "search") show({ type: "palette" });
    else focusSearch((n) => n + 1);
  }
  function setMode(id: string, mode: ConnectionMode) {
    const source = tabs.find((t) => t.id === id);
    if (!source?.profile || source.mode === mode) return;
    connect(source.profile, mode, "", source);
  }
  function createHost(initial?: Host) {
    show({
      type: "edit",
      host: initial ?? { ...emptyHost, group, favorite: view === "favorites" },
      quick: false,
    });
  }
  function connect(
    host: Host,
    mode: ConnectionMode = "shell",
    oneTimeSecret = "",
    source?: Session,
    force = false,
  ) {
    // Explicit new SSH logins can create multiple shells. Opening the files
    // view or using the header targets the existing tab (including pending).
    if (!force && !oneTimeSecret && (source || mode === "files")) {
      const pin = source?.fingerprint ?? liveSystems[systemKey(host)]?.fingerprint;
      const matches = sessions.filter(
        (s) =>
          !s.ended &&
          s.mode === mode &&
          s.profile &&
          sameLogin(s.profile, host) &&
          (!pin || !s.fingerprint || pin === s.fingerprint),
      );
      const existing =
        matches.find((s) => s.id === source?.pairedWith) ??
        matches.find((s) => source && s.pairedWith === source.id) ??
        matches.at(-1);
      if (existing) {
        // One file browser may be visited from several terminals. Remember
        // which one brought the user here, without disturbing the live PTY.
        if (source && mode === "files" && !("oneTime" in existing)) {
          setSessions((list) =>
            list.map((t) => (t.id === existing.id ? { ...t, pairedWith: source.id } : t)),
          );
        }
        activate(existing.id);
        close();
        setIssue("");
        return;
      }
    }
    const id = "pending-" + crypto.randomUUID();
    const request: Pending = {
      id,
      mode,
      profile: host,
      title: host.label,
      oneTime: { current: oneTimeSecret },
      pairedWith: source?.id,
      fingerprint: source?.fingerprint,
      system: source?.system,
    };
    setSessions((list) => {
      if (!source) return [...list, request];
      const after = list.findIndex((t) => t.id === source.id) + 1;
      return [...list.slice(0, after), request, ...list.slice(after)];
    });
    activate(id);
    close();

    setIssue("");
  }
  function recordLogin(profile: Host, remembered: boolean, system: string, verified: Pin) {
    const key = systemKey(profile);
    setLiveSystems((prev) => {
      const old = prev[key];
      const replaced = (old?.fingerprint ?? verified.saved) !== verified.current;
      // An unknown OS on a different machine must mask the old cached icon.
      const os = system || (replaced ? "" : old?.os);
      return { ...prev, [key]: { fingerprint: verified.current, os } };
    });
    if (remembered) cloud.changed();
    if (remembered) void reload();
    if (profile.id && prefs.logHistory)
      setRecent((old) => [profile.id, ...old.filter((i) => i !== profile.id)].slice(0, 100));
  }
  function finish(p: Pending, id: string, remembered: boolean, system: string, verified?: Pin) {
    const profile = remembered ? { ...p.profile, hasSecret: true } : p.profile;
    if (verified) recordLogin(profile, remembered, system, verified);
    const fingerprint = verified?.current ?? p.fingerprint;
    const pairedWith = p.fingerprint && p.fingerprint !== fingerprint ? undefined : p.pairedWith;
    setSessions((list) =>
      list.map((t) =>
        t.id === p.id
          ? { id, profile, mode: p.mode, title: p.title, pairedWith, system, fingerprint }
          : t,
      ),
    );
    activate((current) => (current === p.id ? id : current));
  }
  function startQuick(host: Host, mode: ConnectionMode) {
    setIssue("");
    show({ type: "edit", host: { ...host, group }, quick: true, mode });
  }
  async function save(p: Host, secret: string | null, forget: boolean, embedKey: boolean) {
    if (!isTauri()) throw desktopRequired();
    const saved = await invoke<Host>("save_host", {
      profile: nativeHost(p),
      expected: p.revision,
      secret,
      forget,
      embedKey,
    }).catch((e) => {
      void reload();
      throw e;
    });
    cloud.changed();
    setHosts((previous) => [saved, ...previous.filter((h) => h.id !== saved.id)]);
    if (
      !active &&
      ((group && saved.group !== group) ||
        (!p.id && !["all", "search", "groups", "favorites"].includes(view)))
    )
      openView("all");

    setIssue("");
    return saved;
  }
  async function remove(host: Host) {
    setBusy(true);
    try {
      await invoke("delete_host", { id: host.id, expected: host.revision });
      cloud.changed();
      const rest = hosts.filter((p) => p.id !== host.id);
      setHosts(rest);
      setRecent((old) => old.filter((id) => id !== host.id));
      if (group && !rest.some((p) => p.group === group)) openView("all");
      close();
    } catch (e) {
      setIssue(String(e));
      void reload();
      close();
    } finally {
      setBusy(false);
    }
  }
  async function favorite(host: Host) {
    if (!isTauri()) throw desktopRequired();
    const saved = await invoke<Host>("set_favorite", {
      id: host.id,
      expected: host.revision,
      favorite: !host.favorite,
    }).catch((e) => {
      void reload();
      throw e;
    });
    cloud.changed();
    setHosts((previous) => previous.map((h) => (h.id === saved.id ? saved : h)));
  }
  function addTab(id: string, profile: Host | null, mode: ConnectionMode) {
    if (profile?.id && prefs.logHistory)
      setRecent((old) => [profile.id, ...old.filter((i) => i !== profile.id)].slice(0, 100));
    setSessions((prev) => [
      ...prev,
      {
        id,
        profile,
        mode,
        title:
          profile?.label ||
          (prefs.localShell ? prefs.localShell.split(/[\\/]/).at(-1) || localName() : localName()),
      },
    ]);

    setIssue("");
    activate(id);
    close();
  }
  async function local() {
    close();
    if (!isTauri()) {
      setIssue(desktopRequired());
      return;
    }
    try {
      addTab(await invoke<string>("open_local", { path: prefs.localShell || null }), null, "shell");
    } catch (e) {
      setIssue(String(e));
    }
  }
  function closeTab(id: string, confirmed = false) {
    if (transfers.has(id)) return;
    const idx = sessions.findIndex((t) => t.id === id);
    const tab = sessions[idx];
    if (!tab) return;
    const connecting = "oneTime" in tab;
    if (!connecting && !confirmed && ((!tab.ended && prefs.confirmClose) || editing.has(id))) {
      show({ type: "close", id });
      return;
    }
    const pair =
      sessions.find((t) => t.id === tab.pairedWith) ?? sessions.find((t) => t.pairedWith === id);
    if (active === id) activate(pair?.id ?? allTabs[idx + 1]?.id ?? allTabs[idx - 1]?.id ?? "");
    setSessions((prev) => prev.filter((t) => t.id !== id));
    if (connecting) {
      tab.oneTime.current = "";
      return;
    }
    void invoke("close_session", { id }).catch((e) => setIssue(String(e)));
  }
  function transferState(id: string, running: boolean) {
    setTransfers((before) => {
      const after = new Set(before);
      if (running) after.add(id);
      else after.delete(id);
      return after;
    });
  }

  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      // Suppress reload even in a dialog or text field. Do not stop delivery
      // to the terminal, which uses Ctrl+R for reverse history search.
      if ((e.ctrlKey || e.metaKey) && (e.code === "KeyR" || e.key.toLowerCase() === "r"))
        e.preventDefault();
      if (
        e.isComposing ||
        (e.target instanceof Element && e.target.closest(".term-box") && isTerminalControl(e)) ||
        (modal && modal.type !== "palette") ||
        document.querySelector("dialog[open]:not(.launcher-dialog)")
      )
        return;
      const run = shortcutMatches(e, prefs.settingsShortcut)
        ? openSettings
        : shortcutMatches(e, prefs.quickShortcut)
          ? newSession
          : shortcutMatches(e, prefs.hostShortcut)
            ? () => createHost()
            : shortcutMatches(e, prefs.localShortcut)
              ? local
              : undefined;
      if (run) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) void run();
      }
    };
    const preventReload = (e: KeyboardEvent) => {
      // F5 refreshes the active folder when handled in FilePane.
      if (e.key === "F5" || e.key === "BrowserRefresh") e.preventDefault();
    };
    document.addEventListener("keydown", keys, true);
    window.addEventListener("keydown", preventReload);
    return () => {
      document.removeEventListener("keydown", keys, true);
      window.removeEventListener("keydown", preventReload);
    };
  });

  const vault: VaultProps = {
    hosts,
    view,
    group,
    loaded,
    recent,
    prefs,
    sessions: allTabs,
    focus,
    activate,
    navigate: openView,
    quick: startQuick,
    local,
    create: createHost,
    settings: (section) => show({ type: "settings", section }),
    connect,
    refreshSystem,
    edit: (host) => show({ type: "edit", host, quick: false, fromSearch: modal?.type === "palette" }),
    favorite,
  };
  return (
    <HostSystems.Provider value={systems}>
      <div
        className="app"
        style={isUserId(prefs.theme) ? themeStyle(appTheme(prefs)) : undefined}
        data-theme={prefs.theme}
        data-platform={mac ? "mac" : "windows"}
      >
        <TextActions />
        <Sidebar
          prefs={prefs}
          tabs={allTabs}
          active={active}
          transfers={transfers}
          edits={editing}
          view={view}
          group={group}
          groups={groups}
          hostCount={hosts.length}
          openTab={activate}
          closeTab={closeTab}
          openSettings={openSettings}
          local={local}
          navigate={openView}
          newSession={newSession}
          create={() => createHost()}
          toggle={() => update({ ...prefs, compactSidebar: !prefs.compactSidebar })}
          account={<AccountBadge cloud={cloud} open={openSettings} />}
        />
        <main className="desk">
          <Frame
            active={activeTab}
            busy={transfers.size > 0}
            running={transfers.has(active)}
            changed={editing.get(active)}
            prefs={prefs}
            switchMode={(files) => setMode(active, files ? "files" : "shell")}
            search={newSession}
            find={() => setFindIn(findIn === active ? "" : active)}
            close={() => closeTab(active)}
          />
          {issue && (
            <div className="app-alert">
              <Message error={issue} />
              <button className="secondary" onClick={() => setIssue("")}>
                {tr("Закрыть")}
              </button>
            </div>
          )}
          {!active &&
            (view === "keys" ? (
              <Suspense fallback={<div className="pending">{tr("Открываем библиотеку…")}</div>}>
                <KeyLibrary
                  hosts={hosts}
                  action={modal?.type === "key" ? modal.action : undefined}
                  setAction={(action) => show(action ? { type: "key", action } : null)}
                  changed={(refreshHosts) => {
                    if (refreshHosts) void reload();
                    cloud.changed();
                  }}
                  edit={(host) => show({ type: "edit", host, quick: false })}
                  account={openSettings}
                  enabled={cloud.state.enabled}
                  sync={cloud.busy === "sync" ? tr("Синхронизация…") : syncLabel(cloud.state)}
                />
              </Suspense>
            ) : (
              <Vault key={JSON.stringify([view, group])} {...vault} />
            ))}
          {tabs.map((t) => (
            <Workspace
              key={t.id}
              onSystem={onSystem}
              setSessionEnded={setSessionEnded}
              fileServers={{
                hosts,
                recent,
                onSystem,
                connected: recordLogin,
                tracking: trackEdits,
                edit: (h) =>
                  show({
                    type: "edit",
                    host: hosts.find((item) => item.id === h.id) ?? h,
                    quick: !h.id,
                    mode: "files",
                  }),
              }}
              swapFiles={() => update({ ...prefs, sftpLeft: !prefs.sftpLeft })}
              changeControls={(terminalControls) => update({ ...prefs, terminalControls })}
              prefs={prefs}
              session={t}
              active={active === t.id}
              reconnect={(profile, mode) => connect(profile, mode, "", undefined, true)}
              transferState={transferState}
              search={findIn === t.id}
              setFindIn={setFindIn}
            />
          ))}
          {pending.map((t) => (
            <Connection
              key={t.id}
              pending={t}
              prefs={prefs}
              active={active === t.id}
              close={() => closeTab(t.id)}
              connected={(id, remembered, system, verified) =>
                finish(t, id, remembered, system, verified)
              }
              edit={() => {
                closeTab(t.id);
                openView("search");
                show({
                  type: "edit",
                  host: hosts.find((h) => h.id === t.profile.id) ?? t.profile,
                  quick: !t.profile.id,
                  mode: t.mode,
                });
              }}
            />
          ))}
        </main>
        {(modal?.type === "palette" || (modal?.type === "edit" && modal.fromSearch)) && (
          <Vault {...vault} view="search" group="" dismiss={close} />
        )}
        {modal?.type === "edit" && (
          <HostDialog
            initial={modal.host}
            groups={groups}
            quick={modal.quick}
            mode={modal.mode}
            close={() => {
              if (modal.fromSearch) {
                show({ type: "palette" });
                focusSearch((n) => n + 1);
              } else close();
            }}
            save={save}
            connect={(p, secret) => connect(p, modal.mode, secret)}
            remove={() => show({ type: "delete", host: modal.host })}
          />
        )}
        {modal?.type === "settings" && (
          <Suspense fallback={null}>
            <SettingsPage
              refreshSystems={<SystemRefresh hosts={hosts} refresh={refreshSystem} />}
              account={<Account cloud={cloud} />}
              initialSection={modal.section ?? "account"}
              settings={prefs}
              update={update}
              close={close}
            />
          </Suspense>
        )}
        {modal?.type === "exit" && (
          <Modal title={tr("Закрыть termium?")} close={close}>
            <p>
              {tr(
                "Открытые файлы SFTP перестанут отслеживаться. Сохраните изменения в редакторе перед выходом. Неотправленные копии можно найти в настройках SFTP.",
              )}
            </p>
            <footer>
              <button className="secondary" onClick={close}>
                {tr("Отмена")}
              </button>
              <button
                className="danger"
                disabled={transfers.size > 0}
                onClick={() =>
                  void getCurrentWindow()
                    .destroy()
                    .catch((e) => {
                      close();
                      setIssue(String(e));
                    })
                }
              >
                {tr("Выйти из termium")}
              </button>
            </footer>
          </Modal>
        )}
        {closing && (!closing.ended || editing.has(closing.id)) && (
          <Modal
            title={closing.ended ? tr("Прекратить отслеживание файлов?") : tr("Закрыть сеанс?")}
            close={close}
          >
            {!closing.ended && <p>{tr("Соединение с «{0}» будет закрыто.", closing.title)}</p>}
            {editing.has(closing.id) && (
              <p>
                {tr(
                  "Открытые в редакторе файлы перестанут отслеживаться. Сохраните изменения в редакторе до закрытия сеанса. Неотправленные копии останутся в папке «Настройки → SFTP → Локальные копии».",
                )}
              </p>
            )}
            <footer>
              <button className="secondary" onClick={close}>
                {tr("Отмена")}
              </button>
              <button
                className="danger"
                onClick={() => {
                  closeTab(closing.id, true);
                  close();
                }}
              >
                {closing.ended ? tr("Закрыть вкладку") : tr("Завершить сеанс")}
              </button>
            </footer>
          </Modal>
        )}
        {modal?.type === "delete" && (
          <Modal title={tr("Удалить хост?")} close={close} busy={busy}>
            <p>
              {tr(
                "Профиль «{0}» и его пароль будут удалены. При синхронизации изменение попадёт на другие устройства. Исходные файлы ключей и сохранённый отпечаток сервера останутся на месте.",
                modal.host.label,
              )}
            </p>
            <footer>
              <button className="secondary" disabled={busy} onClick={close}>
                {tr("Отмена")}
              </button>
              <button className="danger" disabled={busy} onClick={() => void remove(modal.host)}>
                {tr("Удалить")}
              </button>
            </footer>
          </Modal>
        )}
      </div>
    </HostSystems.Provider>
  );
}
