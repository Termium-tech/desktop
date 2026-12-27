import { tr, locale } from "./i18n";
import { invoke } from "./bridge";
import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Fingerprint,
  FolderOpen,
  KeyRound,
  List,
  LoaderCircle,
  Server,
  Terminal,
} from "lucide-react";
import { Message } from "./Dialogs";
import { HostGlyph } from "./Glyphs";
import type { Host, Session, Settings } from "./model";
import { nativeHost } from "./model";

export type Pin = { current: string; saved: string | null; keyProtected?: boolean };
export type Pending = Session & { profile: Host; oneTime: { current: string } };
type Stage = "checking" | "trust" | "password" | "login" | "failed";
type Props = {
  pending: Pending;
  prefs: Settings;
  active: boolean;
  close: () => void;
  edit: () => void;
  connected: (id: string, remembered: boolean, system: string, verified?: Pin) => void;
};

export function Connection({ pending, prefs, active, close, edit, connected }: Props) {
  const { profile, oneTime } = pending;
  const [stage, setStage] = useState<Stage>("checking");
  const [logs, showLogs] = useState(false);
  const [events, setEvents] = useState<string[]>([]);
  const [pin, setPin] = useState<Pin>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const [remember, rememberPassword] = useState(false);
  const [confirmed, confirm] = useState(false);
  const live = useRef(false);
  const inFlight = useRef<string | null>(null);
  const password = useRef<HTMLInputElement>(null);
  const onSuccess = useRef(connected);
  onSuccess.current = connected;
  const changed = !!pin?.saved && pin.saved !== pin.current;
  const key = !!(profile.keyPath || profile.keyId);
  function log(message: string) {
    const time = new Date().toLocaleTimeString(locale());
    setEvents((prev) => [...prev, time + "   " + message].slice(-50));
  }
  async function login(verified: Pin, secret: string, useSaved: boolean, save: boolean) {
    if (inFlight.current || !live.current) return;
    inFlight.current = crypto.randomUUID();
    setError("");
    setStage("login");
    log(tr("Аутентификация SSH"));
    try {
      const { id, system } = await invoke<{ id: string; system: string }>("open_ssh", {
        attemptId: inFlight.current,
        profile: nativeHost(profile),
        secret,
        useSaved,
        rememberSecret: save,
        fingerprint: verified.current,
        remember: verified.saved !== verified.current,
        replaceFingerprint: verified.saved !== verified.current ? verified.saved : null,
        keepAlive: prefs.keepAlive,
        termType: prefs.termType,
        postQuantum: prefs.postQuantum,
        detectOs: prefs.detectOS,
        filesOnly: pending.mode === "files",
      });
      if (live.current) onSuccess.current(id, save, system, verified);
      else void invoke("close_session", { id }).catch(() => {});
    } catch (e) {
      if (!live.current) return;
      log(tr("Подключение не удалось"));
      setStage("password");
      setError(String(e));
    } finally {
      inFlight.current = null;
    }
  }
  function proceed(verified: Pin) {
    const value = oneTime.current;
    oneTime.current = "";
    if (value || profile.hasSecret || (key && !verified.keyProtected)) {
      void login(verified, value, !value && !!profile.hasSecret, false);
    } else {
      log(key ? tr("Ожидание кодовой фразы") : tr("Ожидание ввода пароля"));
      setStage("password");
    }
  }
  useEffect(() => {
    live.current = true;
    let cancelled = false;
    setPin(undefined);
    confirm(false);
    setError("");
    setStage("checking");
    if (pending.pairedWith && !attempt) {
      // Share the authenticated transport when possible. A closed session
      // or a server channel limit requires a fresh, verified login.
      setStage("login");
      void invoke<string>("open_companion", { id: pending.pairedWith })
        .then((id) => {
          if (!cancelled) onSuccess.current(id, false, pending.system ?? "");
          else void invoke("close_session", { id }).catch(() => {});
        })
        .catch(() => {
          if (!cancelled) retry(1);
        });
    } else if (profile.needsKeySelection) {
      setError(tr("Выберите локальный файл SSH-ключа на этом компьютере."));
      setStage("failed");
    } else {
      log(tr("Проверка ключа сервера"));
      void invoke<Pin>("verify_server", {
        host: profile.host,
        port: profile.port,
        keyId: profile.keyId,
        postQuantum: prefs.postQuantum,
      })
        .then((result) => {
          if (cancelled) return;
          setPin(result);
          if (result.current === result.saved) {
            log(tr("Отпечаток совпадает"));
            proceed(result);
          } else {
            log(result.saved ? tr("Ключ сервера изменился") : tr("Сервер ещё не известен"));
            setStage("trust");
          }
        })
        .catch((e) => {
          if (cancelled) return;
          log(tr("Ошибка проверки ключа"));
          setError(String(e));
          setStage("failed");
        });
    }
    return () => {
      live.current = false;
      cancelled = true;
      if (inFlight.current) void invoke("cancel_ssh", { attemptId: inFlight.current }).catch(() => {});
    };
  }, [attempt]);
  useEffect(() => {
    if (active && stage === "password") password.current?.focus();
  }, [active, stage]);
  const address = profile.host.includes(":") ? "[" + profile.host + "]" : profile.host;
  const endIcon = pending.mode === "files" ? FolderOpen : Terminal;
  const stageIndex = stage === "checking" || stage === "failed" ? 0 : stage === "trust" ? 1 : 2;
  const stages = [
    { label: tr("Сервер"), icon: Server },
    { label: tr("Отпечаток"), icon: Fingerprint },
    {
      label: stage === "login" ? (pending.mode === "files" ? "SFTP" : "SSH") : tr("Вход"),
      icon: stage === "login" ? endIcon : KeyRound,
    },
  ];
  return (
    <section hidden={!active} className="connecting" aria-label={tr("Подключение")}>
      <div className="connection-body">
        <div className="connection-head">
          <HostGlyph host={profile} />
          <div className="identity">
            <b>{profile.label}</b>
            <small>
              {pending.mode === "files" ? "SFTP" : "SSH"} {address}:{profile.port}
            </small>
          </div>
          <button className="log-toggle" aria-expanded={logs} onClick={() => showLogs(!logs)}>
            <List />
            {logs ? tr("Скрыть лог") : tr("Показать лог")}
          </button>
        </div>
        <div
          className={"connection-line " + stage}
          role="status"
          aria-label={
            stage === "login"
              ? tr("Аутентификация SSH")
              : stage === "checking"
                ? tr("Проверяем ключ сервера")
                : tr("Ожидание")
          }
        >
          {stages.map(({ label, icon: Icon }, i) => (
            <div key={i} className={i === stageIndex ? "present" : i < stageIndex ? "done" : "next"}>
              <span>
                {i < stageIndex ? (
                  <Check />
                ) : i === stageIndex && (stage === "checking" || stage === "login") ? (
                  <LoaderCircle className="spin" />
                ) : (
                  <Icon />
                )}
              </span>
              {label}
            </div>
          ))}
        </div>
        {(stage === "checking" || stage === "login") && (
          <p className="progress-caption">
            {stage === "login" ? tr("Выполняем вход…") : tr("Проверяем ключ сервера…")}
          </p>
        )}
        {stage === "trust" && pin && (
          <div className={"host-trust" + (changed ? " changed" : "")}>
            <strong>
              {changed ? <AlertTriangle /> : <Fingerprint />}
              {changed ? tr("Ключ сервера изменился") : tr("Первое подключение")}
            </strong>
            <p>
              {changed
                ? tr(
                    "Сверьте новый отпечаток с администратором. Изменение ключа может указывать на подмену сервера.",
                  )
                : tr(
                    "Сверьте отпечаток SSH с владельцем сервера. Сохранить его для следующих подключений?",
                  )}
            </p>
            {changed && (
              <>
                <small>{tr("Сохранённый отпечаток")}</small>
                <code>{pin.saved}</code>
                <small>{tr("Новый отпечаток")}</small>
              </>
            )}
            <code>{pin.current}</code>
            {changed && (
              <label>
                <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />
                {tr("Я проверил новый отпечаток")}
              </label>
            )}
            <button
              className={changed ? "danger" : "primary"}
              disabled={changed && !confirmed}
              onClick={() => {
                log(tr("Отпечаток подтверждён"));
                proceed(pin);
              }}
            >
              {changed ? tr("Заменить и продолжить") : tr("Сохранить и продолжить")}
            </button>
          </div>
        )}
        {stage === "password" && pin && (
          <form
            className="ssh-login"
            onSubmit={(e) => {
              e.preventDefault();
              const value = password.current!.value;
              password.current!.value = "";
              void login(pin, value, false, !!profile.id && remember && !!value);
            }}
          >
            <div className="checked-key">
              <Check />{" "}
              {pin.saved === pin.current
                ? tr("Ключ сервера проверен")
                : tr("Ключ сохранится после входа")}
            </div>
            <label htmlFor={"password-" + pending.id}>
              {key ? tr("Кодовая фраза ключа") : tr("Пароль SSH")} · {profile.username}
            </label>
            <input
              ref={password}
              id={"password-" + pending.id}
              aria-label={key ? tr("Кодовая фраза ключа") : tr("Пароль SSH")}
              type="password"
              autoComplete="off"
              required={!key || pin.keyProtected}
              placeholder={key ? tr("Введите кодовую фразу") : tr("Введите пароль")}
            />
            {profile.id && (
              <label>
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => rememberPassword(e.target.checked)}
                />
                {key
                  ? profile.hasSecret
                    ? tr("Обновить кодовую фразу в профиле")
                    : tr("Сохранить кодовую фразу в профиле")
                  : profile.hasSecret
                    ? tr("Обновить пароль в хранилище")
                    : tr("Сохранить пароль в хранилище")}
              </label>
            )}
            <button className="primary">{tr("Подключиться")}</button>
          </form>
        )}
        <Message error={error} />
        {logs && <pre className="connection-logs">{events.join("\n")}</pre>}
        <div className="connection-buttons">
          <button className="secondary" onClick={close}>
            {tr("Закрыть")}
          </button>
          {(stage === "failed" || error) && !profile.needsKeySelection && (
            <button className="secondary" onClick={() => retry((i) => i + 1)}>
              {tr("Повторить")}
            </button>
          )}
          {error && (
            <button className="secondary" onClick={edit}>
              {tr("Изменить хост")}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
