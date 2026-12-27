import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Download, RefreshCw } from "lucide-react";
import { invoke } from "./bridge";
import { version } from "../package.json";
import { byVersion, releases, type Release, type Platform } from "../../../shared/releases";
import { locale, tr } from "./i18n";

function platform(): Platform | undefined {
  const arch = (window as Window & { __TERMIUM_ARCH__?: string }).__TERMIUM_ARCH__;
  if (navigator.platform.startsWith("Win") && arch === "x86_64") return "windows-x64-setup.exe";
  if (navigator.platform.startsWith("Mac")) {
    if (arch === "aarch64") return "macos-arm64.dmg";
    if (arch === "x86_64") return "macos-x64.dmg";
  }
}
export function ReleaseSettings() {
  const file = platform();
  const [versions, list] = useState<Release[]>([]);
  const [busy, working] = useState(false);
  const [selected, select] = useState("");
  const [error, warn] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      active.current?.abort();
      active.current = null;
    },
    [],
  );
  const current = versions.find((x) => x.version === selected);
  async function check() {
    const ctrl = new AbortController();
    active.current = ctrl;
    warn(false);
    working(true);
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const found = (await releases(ctrl.signal)).filter((x) => file && x.files[file]);
      if (active.current !== ctrl) return;
      list(found);
      select(found[0]?.version ?? "");
      warn(!found.length);
    } catch {
      if (active.current === ctrl) warn(true);
    } finally {
      clearTimeout(timer);
      if (active.current === ctrl) working(false);
    }
  }
  async function open(chosen?: string) {
    warn(false);
    try {
      await invoke("open_release", { version: chosen ?? null });
    } catch {
      warn(true);
    }
  }
  return (
    <div className="pref-releases">
      <div className="pref-row">
        <strong>
          {versions[0]
            ? byVersion(versions[0].version, version) > 0
              ? tr("Доступна новая версия")
              : tr("Установлена последняя версия")
            : tr("Обновления")}
        </strong>
        <button className="secondary" disabled={busy} onClick={check}>
          <RefreshCw className={busy ? "spin" : ""} />
          {busy ? tr("Проверяем…") : tr("Проверить обновления")}
        </button>
      </div>
      {current && (
        <div className="pref-row">
          <select
            dir="ltr"
            aria-label={tr("Версия")}
            value={selected}
            onChange={(e) => select(e.currentTarget.value)}
          >
            {versions.map((r) => (
              <option key={r.version} value={r.version}>
                v{r.version} ·{" "}
                {"\u2068" +
                  new Date(r.date).toLocaleDateString(locale(), { dateStyle: "medium" }) +
                  "\u2069"}
              </option>
            ))}
          </select>
          <button className="primary" onClick={() => open(current.version)}>
            <Download />
            {tr("Скачать")}
          </button>
        </div>
      )}
      {error && <p role="alert">{tr("Откройте список версий на GitHub.")}</p>}
      <button className="release-link" onClick={() => open()}>
        GitHub Releases <ArrowUpRight />
      </button>
    </div>
  );
}
