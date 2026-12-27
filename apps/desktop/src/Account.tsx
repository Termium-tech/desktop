import { nativeError } from "./bridge";
import { tr, locale } from "./i18n";
import { invoke, isTauri } from "./bridge";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  Cloud,
  CloudOff,
  CloudCheck,
  ExternalLink,
  Globe2,
  LoaderCircle,
  Server,
  UserRound,
  ChevronsUpDown,
} from "lucide-react";
import { Message } from "./Dialogs";

type Status = {
  server: string;
  email: string | null;
  site?: string | null;
  offline: boolean;
  available: boolean | null;
  enabled: boolean;
  paused: boolean;
  lastSync: number | null;
  downloaded: boolean;
  conflict: { localCount: number; remoteCount: number } | null;
  error: string | null;
};

type Request =
  | { action: "status" | "check" | "logout" | "lock" | "sync" }
  | { action: "login"; register: boolean }
  | { action: "openAccount" }
  | { action: "offline" | "pause"; value: boolean }
  | { action: "enable" | "changeKey"; passphrase: string }
  | { action: "resolve"; local: boolean };

const empty: Status = {
  server: "",
  email: null,
  site: null,
  offline: false,
  available: null,
  enabled: false,
  paused: false,
  lastSync: null,
  downloaded: false,
  conflict: null,
  error: null,
};

function automatic(s: Status) {
  return s.enabled && !s.offline && !s.paused && !s.conflict;
}

export function useCloud(reload: () => Promise<void>, editing: boolean) {
  const [state, set] = useState(empty);
  const [busy, working] = useState("");
  const running = useRef(false);
  const [dirty, markDirty] = useState(false);
  const revision = useRef(0);
  const changed = () => {
    revision.current++;
    markDirty(true);
  };
  const current = useRef({ reload, editing });
  current.current = { reload, editing };
  const send = useCallback(async (request: Request) => {
    if (running.current || !isTauri()) return false;
    running.current = true;
    const snapshot = revision.current;
    working(request.action);
    try {
      const execute = (req: Request) =>
        invoke<Status>("cloud_action", {
          request:
            req.action === "login" || req.action === "openAccount"
              ? { ...req, language: locale() }
              : req,
        });
      let status = await execute(request);
      let synced = ["sync", "enable", "changeKey", "resolve"].includes(request.action);
      if (
        status.server &&
        !status.offline &&
        (request.action === "status" ||
          (request.action === "pause" && !request.value) ||
          (request.action === "offline" && !request.value)) &&
        !status.error
      ) {
        if (automatic(status) && !current.current.editing) {
          synced = true;
          status = await execute({ action: "sync" });
        } else if (request.action === "status") status = await execute({ action: "check" });
      }
      set(status);
      if (synced && !status.error && !status.conflict && snapshot === revision.current) markDirty(false);
      if (status.downloaded) await current.current.reload();
      return !status.error;
    } catch (e) {
      set((s) => ({ ...s, error: String(e) }));
      return false;
    } finally {
      working("");
      running.current = false;
    }
  }, []);
  useEffect(() => {
    void send({ action: "status" });
  }, [send]);
  useEffect(() => {
    if (!state.server || state.offline) return;
    const id = setInterval(() => {
      if (!current.current.editing && !state.conflict)
        void send({ action: automatic(state) ? "sync" : "check" });
    }, 60000);
    return () => clearInterval(id);
  }, [state, send]);
  useEffect(() => {
    if (!dirty || busy || editing || state.error || !automatic(state)) return;
    const timeout = setTimeout(() => void send({ action: "sync" }), 2200);
    return () => clearTimeout(timeout);
  }, [state, send, dirty, busy, editing]);
  return { state: { ...state, pending: dirty && state.enabled }, send, busy, changed };
}
type Service = ReturnType<typeof useCloud>;
export function syncLabel(s: Status & { pending: boolean }) {
  if (s.offline) return tr("Офлайн");
  if (!s.server) return tr("Локально");
  if (s.available === false) return tr("Сервер недоступен");
  if (s.available === null) return tr("Нет проверки");
  if (s.conflict) return tr("Конфликт");
  if (!s.email) return tr("Сервер доступен");
  if (!s.enabled) return tr("Без синхронизации");
  if (s.paused) return tr("На паузе");
  if (s.error) return tr("Ошибка");
  if (s.pending) return tr("Есть изменения");
  return s.lastSync ? tr("Синхронизировано") : tr("Ожидание");
}
export function AccountBadge({ cloud, open }: { cloud: Service; open: () => void }) {
  const { state: s, busy } = cloud;
  const name = s.email || tr("Вход не выполнен");
  const label =
    busy === "login"
      ? tr("Ожидаем вход в браузере")
      : busy === "sync"
        ? tr("Синхронизация…")
        : syncLabel(s);
  const offline = s.offline || !s.server || s.available === false;
  const Icon = busy
    ? LoaderCircle
    : offline
      ? CloudOff
      : automatic(s) && !s.pending && !s.error
        ? CloudCheck
        : Cloud;
  return (
    <button
      className={"cloud-badge" + (s.error || s.conflict ? " attention" : offline ? "" : " online")}
      title={[name, label, "termium Cloud", s.server, s.error && nativeError(s.error)]
        .filter(Boolean)
        .join(" · ")}
      onClick={open}
    >
      <span className="avatar" aria-hidden>
        {s.email ? s.email[0]?.toUpperCase() : <UserRound />}
      </span>
      <span className="account-name">{name}</span>
      <small>
        <Icon className={busy ? "spin" : ""} />
        {label}
      </small>
      <ChevronsUpDown aria-hidden />
    </button>
  );
}

type Mode = "login" | "changeKey" | "resolveLocal" | "resolveRemote" | "lock";

export function Account({ cloud }: { cloud: Service }) {
  const { state: s, send, busy } = cloud;
  const [mode, choose] = useState<Mode>("login");
  const [warning, warn] = useState("");
  useEffect(() => {
    choose("login");
    warn("");
  }, [s.email]);
  function change(m: Mode) {
    warn("");
    choose(m);
  }
  async function submit(event: FormEvent<HTMLFormElement>, action: "changeKey" | "enable") {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const passphrase = String(data.get("passphrase") || "");
    if (passphrase && passphrase !== data.get("repeat")) {
      warn(tr("Пароли шифрования не совпадают."));
      return;
    }
    const req: Request = { action, passphrase };
    form.reset();
    warn("");
    if (await send(req)) choose("login");
  }
  const status = s.offline
    ? tr("Офлайн")
    : !s.server
      ? tr("Не настроен")
      : s.available === true
        ? tr("Доступен")
        : s.available === false
          ? tr("Недоступен")
          : tr("Не проверен");
  const disabled = !!busy || s.offline;
  const cryptoForm = (action: "changeKey" | "enable") => (
    <form onSubmit={(e) => void submit(e, action)}>
      <p>
        {action === "enable"
          ? tr(
              "Все локальные хосты, пароли и ключи из библиотеки попадут в хранилище аккаунта {0} на {1} в зашифрованном виде. Укажите отдельный пароль хранилища, одинаковый для всех ваших устройств.",
              s.email,
              "termium Cloud",
            )
          : tr(
              "Хранилище будет зашифровано заново. На других устройствах отключите синхронизацию и введите новый пароль.",
            )}
      </p>
      <input
        required
        name="passphrase"
        aria-label={tr("Пароль шифрования")}
        type="password"
        autoComplete="new-password"
        placeholder={tr("Пароль шифрования · от 12 символов")}
        minLength={12}
        maxLength={256}
      />
      <input
        required
        name="repeat"
        aria-label={tr("Повторите пароль шифрования")}
        type="password"
        autoComplete="new-password"
        placeholder={tr("Повторите пароль")}
        minLength={12}
        maxLength={256}
      />
      <p>{tr("Сохраните этот пароль отдельно. Сервер не сможет его восстановить.")}</p>
      <div className="account-actions">
        <button className="primary" disabled={disabled}>
          {action === "enable" ? tr("Включить и синхронизировать") : tr("Сменить пароль шифрования")}
        </button>
        {action === "changeKey" && (
          <button className="secondary" type="button" onClick={() => change("login")}>
            {tr("Отмена")}
          </button>
        )}
      </div>
    </form>
  );
  const canLogin =
    s.server === "https://api.termium.tech" &&
    !s.offline &&
    s.available === true &&
    s.site === "https://termium.tech";
  return (
    <>
      <section className="pref-group account-group">
        <div className="account-title">
          <Server />
          <h2>termium Cloud</h2>
          <span className={s.available && !s.offline ? "up" : ""}>
            {busy === "check" ? tr("Проверка…") : status}
          </span>
        </div>
        <label className="pref-row pref-switch">
          <span>
            {tr("Автономный режим")}
            <small>{tr("Отключает обращения к облаку, SSH и SFTP работают.")}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label={tr("Автономный режим")}
            checked={s.offline}
            disabled={!!busy}
            onChange={(e) => void send({ action: "offline", value: e.target.checked })}
          />
        </label>
        <div className="account-destination">
          <span>{s.server}</span>
          <button
            className="account-link"
            disabled={disabled}
            onClick={() => void send({ action: "check" })}
          >
            {tr("Проверить")}
          </button>
        </div>
      </section>
      {(warning || s.error) && <Message error={warning || s.error || ""} />}
      <section className="pref-group account-group">
        <div className="account-title">
          <UserRound />
          <h2>{tr("Аккаунт")}</h2>
          <span>{s.email ? tr("Вход выполнен") : tr("Вход не выполнен")}</span>
        </div>
        {s.email ? (
          <>
            <div className="pref-row">
              <b>{s.email}</b>
              <button
                type="button"
                className="account-link"
                disabled={disabled}
                onClick={() => void send({ action: "openAccount" })}
              >
                {tr("Управлять на сайте") + " "}
                <ExternalLink />
              </button>
            </div>
            <div className="account-actions">
              <button
                type="button"
                className="secondary"
                disabled={!!busy}
                onClick={() => void send({ action: "logout" })}
              >
                {s.offline ? tr("Выйти на устройстве") : tr("Выйти")}
              </button>
              {s.enabled && (
                <button
                  type="button"
                  className="secondary"
                  disabled={disabled}
                  onClick={() => change("changeKey")}
                >
                  {tr("Сменить пароль шифрования")}
                </button>
              )}
            </div>
          </>
        ) : busy === "login" ? (
          <div className="browser-wait" role="status">
            <LoaderCircle className="spin" />
            <span>
              {tr("Завершите вход в браузере")}
              <small>{tr("Ожидаем ответ от {0}. После входа вернитесь в termium.", s.site)}</small>
            </span>
            <button
              className="secondary"
              onClick={() => void invoke("cancel_browser_login").catch((e) => warn(String(e)))}
            >
              {tr("Отмена")}
            </button>
          </div>
        ) : canLogin ? (
          <>
            <p>
              {tr("Вход и регистрация откроются в браузере на") + " "}
              <b>{s.site}</b>
              {tr(". Пароль аккаунта останется на сайте.")}
            </p>
            <div className="account-actions">
              <button
                className="primary"
                disabled={disabled}
                onClick={() => void send({ action: "login", register: false })}
              >
                <Globe2 />
                {tr("Войти на сайте")}
              </button>
              <button
                className="secondary"
                disabled={disabled}
                onClick={() => void send({ action: "login", register: true })}
              >
                {tr("Создать аккаунт") + " "}
                <ExternalLink />
              </button>
            </div>
          </>
        ) : (
          <p>
            {s.offline
              ? tr("Для входа выключите автономный режим.")
              : tr("Сервер termium пока не готов к работе.")}{" "}
            {tr("Для SSH и SFTP аккаунт не нужен.")}
          </p>
        )}
      </section>
      <section className="pref-group account-group">
        <div className="account-title">
          <Cloud />
          <h2>{tr("Синхронизация")}</h2>
          <span>{!s.enabled ? tr("Выключена") : syncLabel(s)}</span>
        </div>
        {!s.email ? (
          <p>
            {tr(
              "SSH и SFTP доступны без аккаунта. Синхронизация включается отдельно. Пароль шифрования вводится только в приложении и должен совпадать на всех устройствах.",
            )}
          </p>
        ) : !s.enabled ? (
          cryptoForm("enable")
        ) : (
          <>
            <label className="pref-row pref-switch">
              <span>
                {tr("Синхронизировать автоматически")}
                <small>{tr("Проверять изменения каждую минуту")}</small>
              </span>
              <input
                type="checkbox"
                role="switch"
                aria-label={tr("Синхронизировать автоматически")}
                checked={!s.paused}
                disabled={!!busy}
                onChange={(e) => void send({ action: "pause", value: !e.target.checked })}
              />
            </label>
            <p>
              {tr("Последняя синхронизация —")}{" "}
              {s.lastSync
                ? new Date(s.lastSync * 1000).toLocaleString(locale())
                : tr("ещё не выполнялась")}
            </p>
            {s.conflict && (
              <div className="account-conflict">
                <b>{tr("Есть изменения на обоих устройствах")}</b>
                <p>
                  {tr(
                    "Хостов и ключей на компьютере — {0}, на сервере — {1}. Выбранная копия полностью заменит другую, включая пароли и ключи.",
                    s.conflict.localCount,
                    s.conflict.remoteCount,
                  )}
                </p>
                {mode === "resolveLocal" || mode === "resolveRemote" ? (
                  <div className="account-actions">
                    <button
                      disabled={disabled}
                      className="danger"
                      onClick={async () => {
                        if (await send({ action: "resolve", local: mode === "resolveLocal" }))
                          change("login");
                      }}
                    >
                      {mode === "resolveLocal"
                        ? tr("Заменить данные на сервере")
                        : tr("Заменить данные на компьютере")}
                    </button>
                    <button className="secondary" onClick={() => change("login")}>
                      {tr("Отмена")}
                    </button>
                  </div>
                ) : (
                  <div className="account-actions">
                    <button className="secondary" onClick={() => change("resolveLocal")}>
                      {tr("Оставить локальную")}
                    </button>
                    <button className="secondary" onClick={() => change("resolveRemote")}>
                      {tr("Оставить серверную")}
                    </button>
                  </div>
                )}
              </div>
            )}
            {mode === "changeKey" ? (
              cryptoForm("changeKey")
            ) : mode === "lock" ? (
              <>
                <p>
                  {tr(
                    "Пароль шифрования потребуется снова. Хосты и пароли останутся на этом устройстве и в облаке.",
                  )}
                </p>
                <div className="account-actions">
                  <button
                    className="danger"
                    disabled={!!busy}
                    onClick={async () => {
                      if (await send({ action: "lock" })) change("login");
                    }}
                  >
                    {tr("Отключить и забыть ключ")}
                  </button>
                  <button className="secondary" onClick={() => change("login")}>
                    {tr("Отмена")}
                  </button>
                </div>
              </>
            ) : (
              <div className="account-actions">
                <button
                  className="primary"
                  disabled={disabled}
                  onClick={() => void send({ action: "sync" })}
                >
                  {busy === "sync" ? tr("Синхронизация…") : tr("Синхронизировать")}
                </button>
                <button className="secondary" disabled={!!busy} onClick={() => change("lock")}>
                  {tr("Отключить")}
                </button>
              </div>
            )}
          </>
        )}
      </section>
    </>
  );
}
