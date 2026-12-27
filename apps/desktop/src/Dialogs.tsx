import { nativeError } from "./bridge";
import { tr } from "./i18n";
import { invoke } from "./bridge";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  LockKeyhole,
  RectangleEllipsis,
  Star,
  Tag,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { GroupGlyph, HostGlyph, ServerGlyph } from "./Glyphs";
import { cleanHost, type Host, type ConnectionMode } from "./model";
import { keyType, useVaultKeys } from "./vaultKeys";

export function Modal({
  title,
  children,
  close,
  busy = false,
  sheetSubtitle,
  headerAction,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  busy?: boolean;
  sheetSubtitle?: string;
  headerAction?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-initial-focus]")?.focus();
    return () => dialog.close?.();
  }, []);
  return (
    <dialog
      ref={ref}
      className={sheetSubtitle ? "host-sheet" : undefined}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) close();
      }}
    >
      <div className="dialog-inner">
        <header>
          <div>
            <h2>{title}</h2>
            {sheetSubtitle && <small>{sheetSubtitle}</small>}
          </div>
          {headerAction}
          <button className="icon" aria-label={tr("Закрыть")} onClick={close} disabled={busy}>
            <X />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

export function Message({ error }: { error: string }) {
  return error ? (
    <div className="error" role="alert">
      <AlertTriangle size={16} />
      <span>{nativeError(error)}</span>
    </div>
  ) : null;
}

type EditProps = {
  initial: Host;
  groups: string[];
  quick: boolean;
  mode?: ConnectionMode;
  close: () => void;
  remove: () => void;
  save: (p: Host, secret: string | null, forget: boolean, embedKey: boolean) => Promise<Host>;
  connect: (p: Host, oneTimeSecret?: string) => void;
};

function HostMenu({ remove, busy }: { remove: () => void; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <div
      className="host-menu"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (open && e.key === "Escape") {
          e.preventDefault();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="icon"
        title={tr("Действия с хостом")}
        aria-label={tr("Действия с хостом")}
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen(!open)}
      >
        <Ellipsis />
      </button>
      {open && (
        <button className="remove-host" type="button" onClick={remove} disabled={busy}>
          <Trash2 />
          {" " + tr("Удалить хост")}
        </button>
      )}
    </div>
  );
}

// The list opens only on request, never while typing a new group name.
function GroupField({
  value,
  groups,
  change,
}: {
  value: string;
  groups: string[];
  change: (group: string) => void;
}) {
  const [open, show] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <div
      className="host-group"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) show(false);
      }}
      onKeyDown={(e) => {
        if (open && e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          show(false);
          trigger.current?.focus();
        }
      }}
    >
      <label htmlFor="host-group">{tr("Группа")}</label>
      <div className="field-with-icon">
        <GroupGlyph />
        <input
          id="host-group"
          aria-label={tr("Группа")}
          autoComplete="off"
          spellCheck={false}
          placeholder={tr("Без группы")}
          value={value}
          onFocus={() => show(false)}
          onChange={(e) => change(e.target.value)}
        />
        {!!groups.length && (
          <button
            type="button"
            className="icon"
            ref={trigger}
            title={tr("Выбрать группу")}
            aria-label={tr("Выбрать группу")}
            aria-expanded={open}
            onClick={() => show(!open)}
          >
            <ChevronDown />
          </button>
        )}
      </div>
      {open && (
        <div className="host-group-list">
          {["", ...groups.filter(Boolean)].map((group) => (
            <button
              type="button"
              key={group}
              aria-pressed={group === value}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                change(group);
                show(false);
                trigger.current?.focus();
              }}
            >
              <span>{group || tr("Без группы")}</span>
              {value === group && <Check />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function HostDialog({
  initial,
  groups,
  quick,
  mode = "shell",
  close,
  remove,
  save,
  connect,
}: EditProps) {
  const [p, setP] = useState(initial);
  const [keep, setKeep] = useState(!quick);
  const [useKey, setUseKey] = useState(!!(initial.keyId || initial.keyPath));
  const library = useVaultKeys(useKey);
  const [choosing, choose] = useState(false);
  const [keyQuery, filterKeys] = useState("");
  const selectedKey = library.items.find((item) => item.id === p.keyId);
  const plainKey = useKey && selectedKey && !selectedKey.encrypted && !initial.hasSecret;
  const [picked, setPicked] = useState(false);
  const [embedKey, setEmbedKey] = useState(!!initial.embeddedKey);
  const [forget, setForget] = useState(false);
  const [typed, setTyped] = useState(false);
  const [visible, setVisible] = useState(false);
  const secret = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const patch = (data: Partial<Host>) => setP((old) => ({ ...old, ...data }));
  const embed = keep && useKey && !p.keyId && embedKey;
  const moved =
    p.host.trim().toLowerCase() !== initial.host.toLowerCase() ||
    p.username.trim() !== initial.username ||
    p.port !== initial.port;
  const needsFile =
    useKey &&
    !p.keyId &&
    !picked &&
    (initial.needsKeySelection || (initial.embeddedKey && (!embed || moved)));
  const retained =
    initial.hasSecret &&
    !moved &&
    !picked &&
    useKey === !!(initial.keyPath || initial.keyId) &&
    p.keyId === initial.keyId &&
    embed === !!initial.embeddedKey;
  function secretNote() {
    if (!keep) return tr("Данные для входа используются один раз.");
    if (typed)
      return tr("Данные для входа сохранятся в зашифрованном виде и будут доступны при синхронизации.");
    if (retained && !forget)
      return tr("Оставьте поле пустым, чтобы сохранить прежние данные для входа.");
    if (initial.hasSecret) return tr("При сохранении прежние данные для входа будут удалены.");
    if (useKey) return tr("Оставьте поле пустым, если у ключа нет кодовой фразы.");
    return tr("Оставьте поле пустым, чтобы вводить пароль при каждом подключении.");
  }
  const clearInput = () => {
    if (secret.current) secret.current.value = "";
    setTyped(false);
    setVisible(false);
    setForget(false);
  };
  function chooseMethod(key: boolean) {
    if (useKey === key) return;
    clearInput();
    setUseKey(key);
    choose(false);
    setError("");
  }
  function chooseStored(id?: string) {
    choose(false);
    filterKeys("");
    if (p.keyId === id) return;
    clearInput();
    setError("");
    patch({ keyId: id, keyPath: null, embeddedKey: false, needsKeySelection: false });
    setPicked(false);
    setEmbedKey(false);
  }
  const pick = async () => {
    setBusy(true);
    try {
      const keyPath = await invoke<string | null>("pick_key");
      if (keyPath) {
        if (p.keyPath) {
          clearInput();
          setEmbedKey(false);
        }
        patch({ keyPath, keyId: undefined, needsKeySelection: false });
        setPicked(true);
        setError("");
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  async function submit() {
    if (busy) return;
    setBusy(true);
    try {
      if (useKey && p.keyId && !selectedKey)
        throw new Error(tr("Выберите доступный ключ из библиотеки."));
      if (useKey && !p.keyId && (!p.keyPath || needsFile))
        throw new Error(tr("Выберите сохранённый ключ или файл на компьютере"));
      const clean = cleanHost({
        ...p,
        keyPath: useKey && !p.keyId ? p.keyPath : null,
        keyId: useKey ? p.keyId : undefined,
      });
      const value = retained && forget ? null : secret.current?.value || null;
      const profile = keep ? await save(clean, value, !!retained && forget, embed) : clean;
      clearInput();
      if (quick) connect(profile, keep ? undefined : (value ?? undefined));
      else close();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }
  return (
    <Modal
      title={quick ? tr("Быстрое подключение") : p.id ? tr("Изменить хост") : tr("Новый хост")}
      sheetSubtitle={
        quick
          ? (mode === "files" ? "SFTP" : "SSH") +
            (keep ? " " + tr("· С сохранением хоста") : " " + tr("· Разовый вход"))
          : p.id
            ? p.label || p.host
            : tr("SSH и SFTP")
      }
      headerAction={
        <>
          {keep && (
            <label
              className="favorite-host"
              title={p.favorite ? tr("Убрать из избранного") : tr("Добавить в избранное")}
            >
              <input
                type="checkbox"
                aria-label={tr("В избранном")}
                checked={p.favorite}
                onChange={(e) => patch({ favorite: e.target.checked })}
              />
              <Star fill={p.favorite ? "currentColor" : "none"} />
            </label>
          )}
          {p.id && <HostMenu remove={remove} busy={busy} />}
        </>
      }
      close={close}
      busy={busy}
    >
      <form
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="host-fields">
          <section className="network-fields">
            <label htmlFor="host-address">
              {tr("Адрес")}
              <div className="field-with-icon">
                {initial.id ? <HostGlyph host={initial} /> : <ServerGlyph />}
                <input
                  id="host-address"
                  data-initial-focus={!quick || undefined}
                  placeholder={tr("IP или домен")}
                  required
                  value={p.host}
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(e) => patch({ host: e.target.value })}
                />
              </div>
            </label>
            <label htmlFor="host-port">
              {tr("Порт")}
              <input
                id="host-port"
                type="number"
                min={1}
                max={65535}
                value={p.port || ""}
                required
                onChange={(e) => patch({ port: Number(e.target.value) })}
              />
            </label>
          </section>
          {keep && (
            <section className="profile-fields">
              <label>
                {tr("Название")}
                <input
                  aria-label={tr("Название")}
                  placeholder={p.host || tr("Как называть сервер")}
                  value={p.label}
                  onChange={(e) => patch({ label: e.target.value })}
                />
              </label>
              <GroupField value={p.group} groups={groups} change={(group) => patch({ group })} />
            </section>
          )}
          <section className="auth-fields">
            <div className="auth-heading">
              <h3>{tr("Вход на сервер")}</h3>
              <div className="mode-toggle auth" role="group" aria-label={tr("Авторизация")}>
                <button type="button" aria-pressed={!useKey} onClick={() => chooseMethod(false)}>
                  <LockKeyhole />
                  {tr("Пароль")}
                </button>
                <button type="button" aria-pressed={useKey} onClick={() => chooseMethod(true)}>
                  <KeyRound />
                  {tr("SSH-ключ")}
                </button>
              </div>
            </div>
            <div className="field-with-icon">
              <UserRound />
              <input
                aria-label={tr("Пользователь")}
                value={p.username}
                data-initial-focus={(quick && !initial.username) || undefined}
                required
                autoCapitalize="none"
                spellCheck={false}
                placeholder={tr("Пользователь")}
                onChange={(e) => patch({ username: e.target.value })}
              />
            </div>
            {useKey && (
              <>
                <Message error={library.error} />
                {(!!library.items.length || p.keyId) && (
                  <div className="identity-picker">
                    <button
                      type="button"
                      className="pick secondary"
                      aria-label={tr("Ключ из библиотеки")}
                      aria-expanded={choosing}
                      onClick={() => choose(!choosing)}
                    >
                      <KeyRound />
                      <span>
                        {selectedKey?.name ??
                          (p.keyId
                            ? library.loading
                              ? tr("Загрузка…")
                              : tr("Ключ недоступен")
                            : tr("Выбрать сохранённый ключ"))}
                      </span>
                      {selectedKey && <small>{keyType(selectedKey)}</small>}
                      <ChevronRight />
                    </button>
                    {choosing && (
                      <div className="identity-options">
                        {library.items.length > 5 && (
                          <input
                            aria-label={tr("Фильтр ключей")}
                            placeholder={tr("Поиск ключа")}
                            value={keyQuery}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") e.preventDefault();
                            }}
                            onChange={(e) => filterKeys(e.target.value)}
                          />
                        )}
                        {library.items
                          .filter((k) =>
                            (k.name + " " + k.fingerprint)
                              .toLowerCase()
                              .includes(keyQuery.trim().toLowerCase()),
                          )
                          .map((k) => (
                            <button
                              key={k.id}
                              type="button"
                              aria-pressed={p.keyId === k.id}
                              aria-label={k.name}
                              onClick={() => chooseStored(k.id)}
                            >
                              <KeyRound />
                              <span>
                                <bdi>{k.name}</bdi>
                                <small>
                                  {keyType(k)} · {k.fingerprint}
                                </small>
                              </span>
                              {p.keyId === k.id && <Check />}
                            </button>
                          ))}
                        <button type="button" onClick={() => chooseStored()}>
                          <FolderOpen />
                          {tr("Файл на этом компьютере")}
                        </button>
                      </div>
                    )}
                    {!choosing && selectedKey && (
                      <code className="key-print">{selectedKey.fingerprint}</code>
                    )}
                  </div>
                )}
                {!p.keyId && !choosing && (
                  <>
                    <button
                      className="pick secondary"
                      type="button"
                      title={p.keyPath ?? undefined}
                      onClick={pick}
                      disabled={busy}
                    >
                      <FolderOpen />
                      <span>
                        <bdi>
                          {needsFile
                            ? tr("Выберите локальный файл")
                            : initial.embeddedKey && !picked
                              ? tr("Ключ в хранилище")
                              : p.keyPath || tr("Выберите файл ключа")}
                        </bdi>
                      </span>
                    </button>
                    {keep && (
                      <label className="check">
                        <input
                          type="checkbox"
                          checked={embedKey}
                          onChange={(e) => setEmbedKey(e.target.checked)}
                        />
                        {tr("Хранить копию ключа OpenSSH")}
                      </label>
                    )}
                    {keep && (
                      <p className="note">
                        {needsFile
                          ? tr("Укажите путь к ключу на этом устройстве.")
                          : embed
                            ? tr("Ключ появится в библиотеке и войдёт в зашифрованную синхронизацию.")
                            : tr("В хранилище попадёт только путь к файлу ключа.")}
                      </p>
                    )}
                  </>
                )}
              </>
            )}
            {!plainKey && (
              <>
                <div className="field-with-icon host-secret">
                  <RectangleEllipsis />
                  <input
                    ref={secret}
                    data-initial-focus={(quick && !!initial.username) || undefined}
                    aria-label={useKey ? tr("Кодовая фраза ключа") : tr("Пароль SSH")}
                    placeholder={
                      retained && !forget
                        ? "••••••••••"
                        : useKey
                          ? tr("Кодовая фраза ключа")
                          : tr("Пароль SSH")
                    }
                    type={visible ? "text" : "password"}
                    autoComplete="new-password"
                    autoCapitalize="none"
                    spellCheck={false}
                    disabled={busy || (retained && forget)}
                    onChange={(e) => {
                      setTyped(!!e.target.value);
                      if (!e.target.value) setVisible(false);
                      else setForget(false);
                    }}
                  />
                  <button
                    type="button"
                    className="icon"
                    aria-label={visible ? tr("Скрыть введённое") : tr("Показать введённое")}
                    disabled={busy || !typed}
                    onClick={() => setVisible(!visible)}
                  >
                    {visible ? <Eye /> : <EyeOff />}
                  </button>
                </div>
                {retained && !typed && (
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={forget}
                      onChange={(e) => setForget(e.target.checked)}
                    />
                    {useKey ? tr("Забыть кодовую фразу") : tr("Забыть пароль")}
                  </label>
                )}
                <p className="note" role="status">
                  {secretNote()}
                </p>
              </>
            )}
          </section>
          {keep && (
            <details className="extra-host">
              <summary>
                <ChevronRight />
                {tr("Дополнительно")}
                <small>
                  {[p.tags, p.backspace === "bs" ? "Ctrl+H" : p.backspace === "del" ? "Ctrl+?" : ""]
                    .filter(Boolean)
                    .join(" · ")}
                </small>
              </summary>
              <div className="profile-fields">
                <label>
                  {tr("Теги")}
                  <div className="field-with-icon">
                    <Tag />
                    <input
                      aria-label={tr("Теги")}
                      value={p.tags || ""}
                      placeholder={tr("Через запятую")}
                      onChange={(e) => patch({ tags: e.target.value })}
                    />
                  </div>
                </label>
                <label>
                  Backspace
                  <select
                    value={p.backspace || ""}
                    onChange={(e) => patch({ backspace: e.target.value as Host["backspace"] })}
                  >
                    <option value="">{tr("По умолчанию")}</option>
                    <option value="bs">Ctrl+H (BS)</option>
                    <option value="del">Ctrl+? (DEL)</option>
                  </select>
                </label>
              </div>
            </details>
          )}
          {quick && (
            <label className="check">
              <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
              {tr("Сохранить в хостах")}
            </label>
          )}
        </div>
        <footer>
          <Message error={error} />
          <button type="button" className="secondary" onClick={close} disabled={busy}>
            {tr("Отмена")}
          </button>
          <button className="primary" disabled={busy}>
            {quick ? (
              <>
                {tr("Продолжить")}
                <ChevronRight />
              </>
            ) : (
              <>
                <Check />
                {tr("Сохранить")}
              </>
            )}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
