import { tr } from "./i18n";
import { lazy, Suspense, useState, useCallback, useEffect } from "react";
import { invoke } from "./bridge";
import type { ConnectionMode, Host, Session, Settings } from "./model";
import type { FileServers } from "./Files";
const Files = lazy(() => import("./Files"));
const TerminalView = lazy(() => import("./TerminalView"));

export function Workspace({
  session,
  setSessionEnded,
  onSystem,
  swapFiles,
  changeControls,
  fileServers,
  active,
  prefs,
  reconnect,
  transferState,
  search,
  setFindIn,
}: {
  session: Session;
  setSessionEnded: (id: string, ended: boolean) => void;
  onSystem: (profile: Host, os: string, fingerprint?: string) => void;
  swapFiles: () => void;
  changeControls: (value: Settings["terminalControls"]) => void;
  fileServers: FileServers;
  active: boolean;
  prefs: Settings;
  reconnect: (profile: Host, mode: ConnectionMode) => void;
  transferState: (id: string, running: boolean) => void;
  search: boolean;
  setFindIn: (id: string) => void;
}) {
  const { id, profile, title, system, fingerprint, ended } = session;
  const files = session.mode === "files";
  const [ready, setReady] = useState(false);
  const onReady = useCallback(() => setReady(true), []);
  const onEndedChange = useCallback(
    (value: boolean) => setSessionEnded(id, value),
    [id, setSessionEnded],
  );
  // Shells have their own EOF. A file tab stays usable until its SSH transport ends.
  useEffect(() => {
    if (!files || ended) return;
    let mounted = true;
    void invoke<boolean>("wait_for_disconnect", { id })
      .then((disconnected) => {
        if (mounted && disconnected) onEndedChange(true);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [files, ended, id, onEndedChange]);
  // Login has already checked the OS. Retry a timed-out check or refine a
  // generic Windows hint when a shell is opened from an SFTP-only login.
  useEffect(() => {
    if (
      !profile ||
      ended ||
      !prefs.detectOS ||
      !ready ||
      (system && system !== "linux" && (system !== "windows" || files))
    )
      return;
    let active = true;
    void invoke<string>("identify_system", { id, filesOnly: files })
      .then((os) => {
        if (active && typeof os === "string" && os) onSystem(profile, os, fingerprint);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [id, profile, ready, prefs.detectOS, onSystem, system, files, fingerprint, ended]);
  const toggleSearch = useCallback((value: boolean) => setFindIn(value ? id : ""), [setFindIn, id]);
  return (
    <div className="workspace" hidden={!active}>
      <Suspense
        fallback={
          <div className="pending">{files ? tr("Открываем SFTP…") : tr("Открываем терминал…")}</div>
        }
      >
        {!files ? (
          <TerminalView
            id={id}
            onReady={onReady}
            onEndedChange={onEndedChange}
            visible={active}
            prefs={prefs}
            changeControls={changeControls}
            backspace={profile?.backspace}
            search={search}
            toggleSearch={toggleSearch}
            reconnect={profile ? () => reconnect(profile, "shell") : undefined}
          />
        ) : (
          profile && (
            <div className="file-wrap">
              <Files
                id={id}
                disconnected={ended}
                servers={fileServers}
                prefs={prefs}
                visible={active}
                host={profile}
                onReady={onReady}
                swap={swapFiles}
                remoteLeft={prefs.sftpLeft}
                title={title}
                showHidden={prefs.showHidden}
                transferState={transferState}
                reconnect={() => reconnect(profile, "files")}
              />
            </div>
          )
        )}
      </Suspense>
    </div>
  );
}
