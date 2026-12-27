import { tr } from "./i18n";
import { useContext, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { HostSystems, systemKey, lookupSystem } from "./Systems";
import type { Host } from "./model";

export function SystemRefresh({
  hosts,
  refresh,
}: {
  hosts: Host[];
  refresh: (host: Host) => Promise<void>;
}) {
  const known = useContext(HostSystems);
  const pending = new Map<string, Host>();
  const usable = (h: Host) => !h.needsKeySelection && !!(h.keyId || h.keyPath || h.hasSecret);
  for (const h of hosts) {
    const key = systemKey(h);
    if (lookupSystem(known, h) && known[key] !== "linux") continue;
    const before = pending.get(key);
    if (!before || (!usable(before) && usable(h))) pending.set(key, h);
  }
  const [checking, setChecking] = useState(false);
  const [status, setStatus] = useState("");
  const [issues, setIssues] = useState<string[]>([]);
  const live = useRef(false);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  async function check() {
    live.current = true;
    setChecking(true);
    setIssues([]);
    const errors: string[] = [];
    let success = 0;
    for (const host of pending.values()) {
      if (!live.current) break;
      setStatus(tr("Проверяем {0} · {1} из {2}", host.label, success + errors.length + 1, pending.size));
      try {
        await refresh(host);
        success++;
      } catch (error) {
        errors.push(host.label + " — " + String(error));
      }
    }
    setStatus(
      (live.current ? tr("Определено") + " " : tr("Остановлено · определено") + " ") +
        success +
        (" " + tr("из") + " ") +
        pending.size,
    );
    setIssues(errors);
    setChecking(false);
    live.current = false;
  }
  if (!pending.size && !status) return null;
  return (
    <div className="os-refresh">
      <p>
        {tr(
          "Проверка старых профилей использует сохранённый отпечаток и данные входа для чтения сведений по SFTP. Без пароля или ключа доступны только сведения SSH.",
        )}
      </p>
      <div>
        {checking ? (
          <button
            className="secondary"
            onClick={() => {
              live.current = false;
              setStatus(tr("Останавливаем после текущего хоста…"));
            }}
          >
            {tr("Остановить")}
          </button>
        ) : (
          !!pending.size && (
            <button className="secondary" onClick={() => void check()}>
              <RefreshCw />
              {tr("Определить недостающие ОС ·") + " "}
              {pending.size}
            </button>
          )
        )}
        {status && <small role="status">{status}</small>}
      </div>
      {!!issues.length && (
        <details className="pref-command">
          <summary>{tr("Без результата · {0}", issues.length)}</summary>
          {issues.map((message, i) => (
            <p key={i}>{message}</p>
          ))}
        </details>
      )}
    </div>
  );
}
