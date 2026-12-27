import { formats, locale, tr } from "./i18n";
import { useEffect, useState } from "react";
import {
  Check,
  ChevronRight,
  Cloud,
  Copy,
  Download,
  LockKeyholeOpen,
  HardDrive,
  KeyRound,
  LockKeyhole,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { HostGlyph } from "./Glyphs";
import { Message } from "./Dialogs";
import { KeyDialog, type KeyAction } from "./KeyDialog";
import { fold } from "./hostSearch";
import { endpoint, type Host } from "./model";
import { keyType, useVaultKeys, type VaultKey } from "./vaultKeys";

export type { KeyAction } from "./KeyDialog";
type LibraryProps = {
  hosts: Host[];
  action?: KeyAction;
  setAction: (value: KeyAction | null) => void;
  changed: (refreshHosts?: boolean) => void;
  edit: (host: Host) => void;
  account: () => void;
  enabled: boolean;
  sync: string;
};

function hostCount(n: number) {
  if (!n) return tr("Не используется");
  const form = formats().files.select(n);
  if (locale() === "ar" && form === "two") return "خادمان";
  const suffix = form === "one" ? tr("хост") : form === "few" ? tr("хоста") : tr("хостов");
  return n.toLocaleString(locale()) + " " + suffix;
}

export function KeyLibrary({
  hosts,
  action,
  setAction,
  changed,
  edit,
  account,
  enabled,
  sync,
}: LibraryProps) {
  const keys = useVaultKeys(true, hosts);
  const [query, search] = useState("");
  const [expanded, expand] = useState("");
  const [copied, mark] = useState("");
  const [error, warn] = useState("");
  const [notice, notify] = useState("");
  useEffect(() => {
    if (!notice) return;
    const timeout = setTimeout(() => notify(""), 4500);
    return () => clearTimeout(timeout);
  }, [notice]);
  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => mark(""), 2000);
    return () => clearTimeout(timeout);
  }, [copied]);
  async function copy(item: VaultKey) {
    warn("");
    try {
      await navigator.clipboard.writeText(item.publicKey);
      mark(item.id);
    } catch {
      warn(tr("Не удалось скопировать публичный ключ. Его можно выделить в карточке ключа."));
    }
  }
  const filter = fold(query.trim());
  const filtered = keys.items.filter(
    (item) =>
      !filter ||
      [item.name, keyType(item), item.fingerprint].some((text) => fold(text).includes(filter)),
  );
  const linked = new Map<string, Host[]>();
  for (const host of hosts)
    if (host.keyId) {
      const list = linked.get(host.keyId) ?? [];
      list.push(host);
      linked.set(host.keyId, list);
    }
  return (
    <div className="library key-library">
      <header className="library-heading">
        <h1>{tr("Ключи")}</h1>
        <button className="primary" onClick={() => setAction({ kind: "add" })}>
          <Plus />
          {tr("Добавить ключ")}
        </button>
      </header>
      <div className="library-tools">
        <label className="library-filter">
          <Search />
          <input
            type="text"
            aria-label={tr("Поиск ключей")}
            spellCheck={false}
            placeholder={tr("Поиск по названию, типу или отпечатку")}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          {query && (
            <button className="icon" aria-label={tr("Очистить поиск")} onClick={() => search("")}>
              <X />
            </button>
          )}
        </label>
        <button className="key-sync" onClick={account} title={tr("Настройки синхронизации")}>
          {enabled ? <Cloud /> : <HardDrive />}
          {enabled ? sync : tr("Только на устройстве")}
          <ChevronRight />
        </button>
      </div>
      <Message error={keys.error || error} />
      {notice && (
        <div role="status" className="key-success">
          <Check />
          {notice}
        </div>
      )}
      <span role="status" className="sr-only">
        {copied && tr("Публичный ключ скопирован")}
      </span>
      {keys.error ? (
        <button className="secondary key-retry" onClick={keys.reload}>
          {tr("Повторить")}
        </button>
      ) : keys.loading && !keys.items.length ? (
        <div className="pending">{tr("Открываем библиотеку…")}</div>
      ) : !filtered.length ? (
        <div className="blank-library">
          {filter ? (
            <Search />
          ) : (
            <div className="empty-key">
              <KeyRound />
            </div>
          )}
          <h2>{filter ? tr("Ключи не найдены") : tr("Один ключ для нескольких хостов")}</h2>
          <p>
            {filter
              ? tr("Попробуйте другое название или отпечаток.")
              : tr(
                  "Импортируйте приватный ключ OpenSSH или создайте Ed25519. Затем выберите его в настройках входа на сервер.",
                )}
          </p>
          {filter && (
            <button className="secondary" onClick={() => search("")}>
              {tr("Очистить поиск")}
            </button>
          )}
        </div>
      ) : (
        <div className="key-list" aria-label={tr("Библиотека ключей")}>
          {filtered.map((item) => {
            const targets = linked.get(item.id) ?? [];
            const open = expanded === item.id;
            const copyLabel = copied === item.id ? tr("Скопировано") : tr("Скопировать публичный ключ");
            return (
              <article key={item.id} className="key-item" data-open={open}>
                <div className="key-row">
                  <button
                    className="key-summary"
                    aria-expanded={open}
                    aria-label={item.name}
                    onClick={() => expand(open ? "" : item.id)}
                  >
                    <span className="key-emblem">
                      <KeyRound />
                    </span>
                    <span className="key-label">
                      <strong>
                        <bdi>{item.name}</bdi>
                        {item.encrypted && <LockKeyhole aria-label={tr("Защищён кодовой фразой")} />}
                      </strong>
                      <span>
                        <b>{keyType(item)}</b>
                        <code title={item.fingerprint}>{item.fingerprint}</code>
                      </span>
                    </span>
                    <span className="key-usage">{hostCount(targets.length)}</span>
                    <ChevronRight className="key-disclosure" />
                  </button>
                  <button
                    className="icon"
                    title={copyLabel}
                    aria-label={copyLabel + " · " + item.name}
                    onClick={() => void copy(item)}
                  >
                    {copied === item.id ? <Check className="key-done" /> : <Copy />}
                  </button>
                </div>
                {open && (
                  <div className="key-detail">
                    <h3>{tr("Публичный ключ")}</h3>
                    <code className="public-material">{item.publicKey}</code>
                    <div className="key-protection">
                      <div>
                        {item.encrypted ? <LockKeyhole /> : <LockKeyholeOpen />}
                        <span>
                          {item.encrypted ? tr("Защищён кодовой фразой") : tr("Без кодовой фразы")}
                        </span>
                      </div>
                      <button onClick={() => setAction({ kind: "passphrase", item })}>
                        {item.encrypted ? tr("Сменить фразу") : tr("Задать фразу")}
                      </button>
                    </div>
                    <h3>{tr("Привязанные хосты")}</h3>
                    {targets.length ? (
                      <div className="key-targets">
                        {targets.map((host) => (
                          <button key={host.id} title={endpoint(host)} onClick={() => edit(host)}>
                            <HostGlyph host={host} />
                            <bdi>{host.label}</bdi>
                            <Pencil />
                          </button>
                        ))}
                      </div>
                    ) : (
                      <p>
                        {tr(
                          "Выберите этот ключ в разделе «Вход на сервер» при создании или изменении хоста.",
                        )}
                      </p>
                    )}
                    <div className="key-controls">
                      <button className="key-export" onClick={() => setAction({ kind: "export", item })}>
                        <Download />
                        {tr("Экспортировать приватный ключ")}
                      </button>
                      <button onClick={() => setAction({ kind: "rename", item })}>
                        <Pencil />
                        {tr("Переименовать")}
                      </button>
                      <button
                        disabled={!!targets.length}
                        title={
                          targets.length ? tr("Сначала замените ключ в привязанных хостах") : undefined
                        }
                        onClick={() => setAction({ kind: "delete", item })}
                      >
                        <Trash2 />
                        {tr("Удалить")}
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
      {action && (
        <KeyDialog
          action={action}
          enabled={enabled}
          savedPhrases={
            action.kind === "passphrase" && !!linked.get(action.item.id)?.some((h) => h.hasSecret)
          }
          close={() => setAction(null)}
          done={(id) => {
            setAction(null);
            if (action.kind === "export") {
              notify(tr("Приватный ключ сохранён в файл OpenSSH."));
              return;
            }
            if (action.kind === "passphrase")
              notify(tr("Кодовая фраза сохранена. Отпечаток ключа не изменился."));
            if (action.kind === "add" || action.kind === "rename") search("");
            expand(id);
            keys.reload();
            changed(action.kind === "passphrase");
          }}
        />
      )}
    </div>
  );
}
