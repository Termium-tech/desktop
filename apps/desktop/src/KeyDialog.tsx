import { tr } from "./i18n";
import { invoke } from "./bridge";
import { useState, type FormEvent } from "react";
import { AlertTriangle, FileKey2, FolderOpen, KeyRound, LockKeyhole, LoaderCircle } from "lucide-react";
import { Message, Modal } from "./Dialogs";
import { keyType, type VaultKey } from "./vaultKeys";

export type KeyAction =
  { kind: "add" } | { kind: "rename" | "delete" | "passphrase" | "export"; item: VaultKey };
type PickedKey = Pick<VaultKey, "algorithm" | "fingerprint" | "encrypted"> & { path: string };

type Props = {
  action: KeyAction;
  enabled: boolean;
  savedPhrases: boolean;
  close: () => void;
  done: (id: string) => void;
};

function SecretInput({ label, name }: { label: string; name: "current" | "phrase" | "repeat" }) {
  return (
    <label data-secret>
      {label}
      <input
        name={name}
        type="password"
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="none"
        required
        data-initial-focus={name !== "repeat" || undefined}
      />
    </label>
  );
}

function NewPhrase({ change = false }: { change?: boolean }) {
  return (
    <div className="key-passwords">
      <SecretInput label={change ? tr("Новая кодовая фраза") : tr("Кодовая фраза")} name="phrase" />
      <SecretInput label={tr("Повторите кодовую фразу")} name="repeat" />
    </div>
  );
}

// Keep secrets in the inputs only. Never store them in React state, a host
// object, an error string, or the action shared with the rest of the app.
function readSecrets(form: HTMLFormElement) {
  const field = (name: string) => (form.elements.namedItem(name) as HTMLInputElement | null)?.value;
  const current = field("current");
  const passphrase = field("phrase");
  if (passphrase !== undefined) {
    if (!passphrase.trim()) throw new Error(tr("Введите кодовую фразу. Одних пробелов недостаточно."));
    if (passphrase !== field("repeat")) throw new Error(tr("Кодовые фразы не совпадают."));
    if (current === passphrase) throw new Error(tr("Новая кодовая фраза совпадает с текущей."));
  }
  return { current, passphrase };
}

function keyTitle(action: KeyAction) {
  switch (action.kind) {
    case "add":
      return tr("Добавить ключ");
    case "rename":
      return tr("Переименовать ключ");
    case "delete":
      return tr("Удалить ключ?");
    case "export":
      return tr("Экспорт приватного ключа");
    case "passphrase":
      return action.item.encrypted ? tr("Сменить кодовую фразу") : tr("Задать кодовую фразу");
  }
}

function KeySummary({ item }: { item: VaultKey }) {
  return (
    <div className="key-review">
      <strong>
        <bdi>{item.name}</bdi>
        <small>{keyType(item)}</small>
      </strong>
      <code>{item.fingerprint}</code>
    </div>
  );
}

function Warning({ plain = false }: { plain?: boolean }) {
  return (
    <div className="key-warning">
      <AlertTriangle />
      <p>
        <strong>{tr("Никому не передавайте приватный ключ.")}</strong>{" "}
        {plain
          ? tr("Любой, у кого окажется этот файл, сможет использовать ключ без кодовой фразы.")
          : tr("Для настройки доступа на сервере достаточно публичного ключа.")}
      </p>
    </div>
  );
}

export function KeyDialog({ action, close, done, enabled, savedPhrases }: Props) {
  const [name, setName] = useState(action.kind === "add" ? "" : action.item.name);
  const [generate, setGenerate] = useState(false);
  const [file, setFile] = useState<PickedKey>();
  const [protect, setProtect] = useState(action.kind === "export" && !action.item.encrypted);
  const [confirmed, confirm] = useState(false);
  const [busy, working] = useState(false);
  const [error, warn] = useState("");
  const title = keyTitle(action);
  const label =
    action.kind === "delete"
      ? tr("Удалить")
      : action.kind === "export"
        ? tr("Сохранить в файл…")
        : action.kind === "add"
          ? generate
            ? tr("Создать ключ")
            : tr("Импортировать")
          : tr("Сохранить");

  function source(generated: boolean) {
    if (generate === generated) return;
    setGenerate(generated);
    setProtect(false);
    warn("");
  }
  async function pick() {
    working(true);
    warn("");
    try {
      const picked = await invoke<PickedKey | null>("pick_vault_key");
      if (picked) {
        const basename = (p: string) => p.split(/[\\/]/).at(-1) ?? "";
        if (!name.trim() || name === basename(file?.path ?? ""))
          setName(basename(picked.path).slice(0, 80));
        setProtect(false);
        setFile(picked);
      }
    } catch (e) {
      setFile(undefined);
      setProtect(false);
      warn(e instanceof Error ? e.message : String(e));
    } finally {
      working(false);
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    warn("");
    try {
      const { current, passphrase } = readSecrets(form);
      if (action.kind === "export" && !confirmed) return;
      working(true);
      if (action.kind === "add") {
        if (!generate && !file) return;
        const source = generate
          ? { kind: "generate" }
          : { kind: "file", path: file!.path, fingerprint: file!.fingerprint };
        const args = { name: name.trim(), source, ...(protect ? { passphrase } : {}) };
        done(await invoke<string>("add_vault_key", args));
      } else {
        const { id, revision: expected } = action.item;
        switch (action.kind) {
          case "rename":
            await invoke("rename_vault_key", { id, expected, name: name.trim() });
            break;
          case "delete":
            await invoke("delete_vault_key", { id, expected });
            break;
          case "passphrase":
            await invoke("change_key_passphrase", {
              id,
              expected,
              current: current ?? null,
              passphrase,
            });
            break;
          case "export": {
            const mode = action.item.encrypted
              ? { kind: "preserve" }
              : protect
                ? { kind: "protect", passphrase }
                : { kind: "plain" };
            const saved = await invoke<boolean>("export_vault_key", { id, expected, mode, confirmed });
            if (!saved) {
              confirm(false);
              return;
            }
            break;
          }
        }
        done(action.kind === "delete" ? "" : id);
      }
    } catch (e) {
      if (action.kind === "export") confirm(false);
      warn(e instanceof Error ? e.message : String(e));
      const first = form.querySelector<HTMLInputElement>("input[type=password]");
      first?.focus();
    } finally {
      working(false);
    }
  }
  const protectToggle = (caption: string) => (
    <label className="key-check">
      <input
        type="checkbox"
        checked={protect}
        onChange={(e) => {
          setProtect(e.target.checked);
          confirm(false);
          warn("");
        }}
      />
      {caption}
    </label>
  );
  const invalid =
    ((action.kind === "add" || action.kind === "rename") && !name.trim()) ||
    (action.kind === "add" && !generate && !file) ||
    (action.kind === "export" && !confirmed);
  return (
    <Modal title={title} close={close} busy={busy}>
      <form className="key-editor" onSubmit={(e) => void submit(e)}>
        <div className="key-scroll">
          <fieldset className="key-editor-fields" disabled={busy}>
            {action.kind === "add" && (
              <div role="group" aria-label={tr("Источник ключа")} className="mode-toggle key-source">
                <button type="button" aria-pressed={!generate} onClick={() => source(false)}>
                  <FileKey2 />
                  {" " + tr("Из файла")}
                </button>
                <button type="button" aria-pressed={generate} onClick={() => source(true)}>
                  <KeyRound />
                  {" " + tr("Создать Ed25519")}
                </button>
              </div>
            )}
            {(action.kind === "add" || action.kind === "rename") && (
              <label>
                {tr("Название ключа")}
                <input
                  data-initial-focus
                  required
                  maxLength={80}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={tr("Например, Svatix")}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
            )}
            {action.kind === "delete" && (
              <>
                <p>
                  {enabled
                    ? tr(
                        "Ключ «{0}» будет удалён из хранилища и с синхронизируемых устройств. Это действие нельзя отменить.",
                        action.item.name,
                      )
                    : tr(
                        "Ключ «{0}» будет удалён из хранилища. Это действие нельзя отменить.",
                        action.item.name,
                      )}
                </p>
                <code>{action.item.fingerprint}</code>
                <p>{tr("Публичный ключ на серверах останется на месте.")}</p>
              </>
            )}
            {action.kind === "add" && (
              <>
                {!generate && (
                  <>
                    <button
                      className="secondary pick"
                      type="button"
                      title={file?.path}
                      onClick={() => void pick()}
                    >
                      <FolderOpen />
                      <span>
                        <bdi>
                          {file?.path.split(/[\\/]/).at(-1) || tr("Выбрать приватный ключ OpenSSH")}
                        </bdi>
                      </span>
                    </button>
                    {file && (
                      <div className="key-review">
                        <strong>
                          {keyType(file)}
                          <small>
                            {file.encrypted ? tr("Защищён кодовой фразой") : tr("Без кодовой фразы")}
                          </small>
                        </strong>
                        <code>{file.fingerprint}</code>
                      </div>
                    )}
                    <Warning />
                  </>
                )}
                {(generate || (file && !file.encrypted)) && (
                  <>
                    {protectToggle(tr("Защитить ключ кодовой фразой"))}
                    {protect && (
                      <>
                        <NewPhrase />
                        <p>
                          {tr("Запомните фразу. Она понадобится для входа с этим ключом.")}
                          {!generate && " " + tr("Исходный файл останется без изменений.")}
                        </p>
                      </>
                    )}
                  </>
                )}
                {!generate && file?.encrypted && (
                  <p>{tr("Существующая кодовая фраза сохранится. Она понадобится при подключении.")}</p>
                )}
                {generate && !protect && (
                  <p>
                    {tr("После создания скопируйте публичный ключ и добавьте его на нужные серверы.")}
                  </p>
                )}
                <p className="key-privacy">
                  <LockKeyhole />
                  {enabled
                    ? tr("Ключ войдёт в зашифрованную синхронизацию вместе с хостами.")
                    : tr("Ключ сохранится на устройстве в зашифрованном виде. Синхронизация выключена.")}
                </p>
              </>
            )}
            {action.kind === "passphrase" && (
              <>
                <KeySummary item={action.item} />
                {action.item.encrypted && (
                  <SecretInput label={tr("Текущая кодовая фраза")} name="current" />
                )}
                <NewPhrase change={action.item.encrypted} />
                <p>
                  {tr(
                    "На серверах ничего менять не нужно. Ранее выгруженные копии ключа сохранят прежнюю защиту.",
                  )}
                </p>
                {savedPhrases && (
                  <p className="key-reminder">
                    {tr(
                      "Сохранённые в привязанных хостах фразы будут удалены. Новую можно запомнить при следующем входе.",
                    )}
                  </p>
                )}
              </>
            )}
            {action.kind === "export" && (
              <>
                <KeySummary item={action.item} />
                <Warning plain={!action.item.encrypted && !protect} />
                {action.item.encrypted ? (
                  <p className="key-privacy">
                    <LockKeyhole />
                    {tr("Файл OpenSSH сохранится с действующей кодовой фразой.")}
                  </p>
                ) : (
                  <>
                    {protectToggle(tr("Защитить файл кодовой фразой"))}
                    {protect && (
                      <>
                        <NewPhrase />
                        <p>
                          {tr(
                            "Фраза защитит только файл OpenSSH. Ключ в библиотеке останется без кодовой фразы.",
                          )}
                        </p>
                      </>
                    )}
                  </>
                )}
                <label className="key-check key-confirm">
                  <input
                    type="checkbox"
                    required
                    checked={confirmed}
                    onChange={(e) => confirm(e.target.checked)}
                  />
                  {action.item.encrypted || protect
                    ? tr("Я понимаю риск и хочу сохранить приватный ключ")
                    : tr("Я понимаю риск и хочу сохранить ключ без кодовой фразы")}
                </label>
              </>
            )}
          </fieldset>
        </div>
        <footer>
          <Message error={error} />
          <button type="button" className="secondary" disabled={busy} onClick={close}>
            {tr("Отмена")}
          </button>
          <button
            className={
              action.kind === "delete" ||
              (action.kind === "export" && !action.item.encrypted && !protect)
                ? "danger"
                : "primary"
            }
            disabled={busy || invalid}
          >
            {busy && <LoaderCircle className="spin" />}
            {label}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
