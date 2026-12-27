// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { useState } from "react";
import { KeyLibrary, type KeyAction } from "./KeyLibrary";
import { emptyHost } from "./model";

const key = {
  id: "local-key-01",
  name: "Lab",
  algorithm: "ssh-ed25519",
  fingerprint: "SHA256:fixture",
  publicKey: "ssh-ed25519 test",
  encrypted: false,
  revision: [4, 6, 8],
};
const button = (name: string) => screen.getByRole("button", { name });
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const dialog = () => within(screen.getByRole("dialog"));
const confirm = () => screen.getByRole("checkbox", { name: /^Я понимаю риск/ });
const accept = () => button("Сохранить в файл…") as HTMLButtonElement;
const expected = { id: key.id, expected: key.revision };
const host = {
  ...emptyHost,
  username: "demo",
  host: "host.invalid",
  id: "one",
  label: "One",
  keyId: key.id,
};

beforeEach(() => {
  vi.stubGlobal("isTauri", true);
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  mockWindows("main");
});
afterEach(() => {
  cleanup();
  clearMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount({ protectedKey = false, saved = false, creating = false } = {}) {
  const user = userEvent.setup();
  const changed = vi.fn();
  const exported = vi.fn((_args: unknown) => true);
  const updated = vi.fn((_args: unknown) => {});
  const added = vi.fn((_args: unknown) => key.id);
  const pick = vi.fn(() => ({
    path: "C:\\test\\personal",
    encrypted: protectedKey,
    fingerprint: key.fingerprint,
    algorithm: key.algorithm,
  }));
  let items = creating ? [] : [{ ...key, encrypted: protectedKey }];
  mockIPC((cmd, args) => {
    if (cmd === "vault_keys") return items;
    if (cmd === "export_vault_key") return exported(args);
    if (cmd === "pick_vault_key") return pick();
    if (cmd === "add_vault_key") {
      items = [{ ...key, encrypted: true }];
      return added(args);
    }
    if (cmd === "change_key_passphrase") {
      updated(args);
      items = [{ ...key, encrypted: true, revision: [1, 3, 5] }];
      return;
    }
    throw Error(cmd);
  });
  function TestLibrary() {
    const [action, setAction] = useState<KeyAction | null>(null);
    return (
      <KeyLibrary
        hosts={creating ? [] : [{ ...host, hasSecret: saved }]}
        action={action ?? undefined}
        setAction={setAction}
        changed={changed}
        edit={vi.fn()}
        account={vi.fn()}
        enabled
        sync="Синхронизировано"
      />
    );
  }
  render(<TestLibrary />);
  const expand = async () => user.click(await screen.findByRole("button", { name: key.name }));
  const beginExport = async () => {
    await expand();
    await user.click(button("Экспортировать приватный ключ"));
  };
  const phrase = async (value: string, label = "Кодовая фраза") => {
    await user.type(field(label), value);
    await user.type(field("Повторите кодовую фразу"), value);
  };
  return { user, changed, added, updated, exported, expand, beginExport, phrase };
}

it("генерирует защищённый Ed25519 только при совпадении фраз и сохраняет пробелы", async () => {
  const { user, added, changed } = mount({ creating: true });
  await user.click(button("Добавить ключ"));
  await user.click(button("Создать Ed25519"));
  expect(screen.queryByLabelText("Кодовая фраза")).toBeNull();
  await user.type(field("Название ключа"), "Lab");
  await user.click(field("Защитить ключ кодовой фразой"));
  expect(field("Кодовая фраза").type).toBe("password");
  const phrase = " пример из теста ";
  await user.type(field("Кодовая фраза"), phrase);
  await user.type(field("Повторите кодовую фразу"), phrase.trim());
  await user.click(button("Создать ключ"));
  await screen.findByText("Кодовые фразы не совпадают.");
  expect(added).not.toHaveBeenCalled();
  await user.clear(field("Повторите кодовую фразу"));
  await user.type(field("Повторите кодовую фразу"), phrase);
  await user.click(button("Создать ключ"));
  await screen.findByText("Защищён кодовой фразой");
  expect(added).toHaveBeenCalledExactlyOnceWith({
    name: "Lab",
    source: { kind: "generate" },
    passphrase: phrase,
  });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("при переключении источника удаляет введённую фразу и сохраняет защиту импортированного файла", async () => {
  const { user, added, phrase } = mount({ protectedKey: true, creating: true });
  await user.click(button("Добавить ключ"));
  await user.click(button("Создать Ed25519"));
  await user.click(field("Защитить ключ кодовой фразой"));
  await phrase("must be cleared");
  await user.click(button("Из файла"));
  await screen.findByText("Никому не передавайте приватный ключ.");
  await user.click(button("Выбрать приватный ключ OpenSSH"));
  expect(field("Название ключа").value).toBe("personal");
  expect(dialog().getByText(key.fingerprint)).toBeTruthy();
  expect(dialog().getByText("Защищён кодовой фразой")).toBeTruthy();
  expect(dialog().queryByLabelText("Защитить ключ кодовой фразой")).toBeNull();
  await user.click(button("Импортировать"));
  expect(added).toHaveBeenCalledExactlyOnceWith({
    name: "personal",
    source: { kind: "file", path: "C:\\test\\personal", fingerprint: key.fingerprint },
  });
});

it("может установить защиту при импорте незашифрованной копии", async () => {
  const { user, added, phrase } = mount({ creating: true });
  await user.click(button("Добавить ключ"));
  await user.click(button("Выбрать приватный ключ OpenSSH"));
  await user.click(field("Защитить ключ кодовой фразой"));
  await phrase("test copy");
  await user.click(button("Импортировать"));
  expect(added).toHaveBeenCalledExactlyOnceWith({
    name: "personal",
    source: { kind: "file", path: "C:\\test\\personal", fingerprint: key.fingerprint },
    passphrase: "test copy",
  });
});

it("защищает существующий ключ и перезагружает связанные профили", async () => {
  const { user, expand, updated, changed, phrase } = mount();
  await expand();
  await user.click(button("Задать фразу"));
  expect(dialog().queryByLabelText("Текущая кодовая фраза")).toBeNull();
  await phrase("new secret");
  await user.click(button("Сохранить"));
  await screen.findByRole("button", { name: "Сменить фразу" });
  expect(updated).toHaveBeenCalledExactlyOnceWith({
    ...expected,
    current: null,
    passphrase: "new secret",
  });
  expect(changed).toHaveBeenCalledExactlyOnceWith(true);
});

it("требует текущую фразу для смены, объясняет сброс и не показывает успешный результат при ошибке", async () => {
  const { user, expand, updated, changed, phrase } = mount({ protectedKey: true, saved: true });
  await expand();
  await user.click(button("Сменить фразу"));
  expect(screen.getByText(/Сохранённые в привязанных хостах фразы будут удалены/)).toBeTruthy();
  await phrase("new secret", "Новая кодовая фраза");
  await user.click(button("Сохранить"));
  expect(updated).not.toHaveBeenCalled();
  updated.mockImplementationOnce(() => {
    throw Error("Проверьте текущую кодовую фразу.");
  });
  await user.type(field("Текущая кодовая фраза"), "wrong");
  await user.click(button("Сохранить"));
  await screen.findByRole("alert");
  expect(changed).not.toHaveBeenCalled();
  await user.clear(field("Текущая кодовая фраза"));
  await user.type(field("Текущая кодовая фраза"), "correct");
  await user.click(button("Сохранить"));
  expect(updated).toHaveBeenLastCalledWith({
    ...expected,
    current: "correct",
    passphrase: "new secret",
  });
  expect(changed).toHaveBeenCalledTimes(1);
});

it("переход к файлу без фразы сбрасывает согласие, отмена выбора не меняет облако", async () => {
  const { user, exported, changed, beginExport, phrase } = mount();
  const copy = vi.spyOn(navigator.clipboard, "writeText");
  await beginExport();
  expect(dialog().getByText("Никому не передавайте приватный ключ.")).toBeTruthy();
  expect(field("Защитить файл кодовой фразой").checked).toBe(true);
  await phrase("unused");
  expect(accept().disabled).toBe(true);
  await user.click(confirm());
  expect(accept().disabled).toBe(false);
  await user.click(field("Защитить файл кодовой фразой"));
  expect(accept().disabled).toBe(true);
  expect(screen.queryByLabelText("Кодовая фраза")).toBeNull();
  expect(dialog().getByText(/Любой, у кого окажется этот файл/)).toBeTruthy();
  await user.click(confirm());
  exported.mockReturnValueOnce(false);
  await user.click(accept());
  expect(exported).toHaveBeenCalledExactlyOnceWith({
    ...expected,
    confirmed: true,
    mode: { kind: "plain" },
  });
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(accept().disabled).toBe(true);
  expect(screen.queryByText("Приватный ключ сохранён в файл OpenSSH.")).toBeNull();
  await user.click(button("Отмена"));
  expect(changed).not.toHaveBeenCalled();
  expect(copy).not.toHaveBeenCalled();
});

it("кодовая фраза экспортной копии не меняет оригинал и не запускает синхронизацию", async () => {
  const { user, exported, changed, beginExport, phrase, updated } = mount();
  await beginExport();
  await phrase("backup only");
  await user.click(confirm());
  await user.click(accept());
  await screen.findByText("Приватный ключ сохранён в файл OpenSSH.");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(exported).toHaveBeenCalledExactlyOnceWith({
    ...expected,
    confirmed: true,
    mode: { kind: "protect", passphrase: "backup only" },
  });
  expect(button("Задать фразу")).toBeTruthy();
  expect(updated).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
});

it("экспортирует защищённый файл как есть и оставляет окно открытым при ошибке записи", async () => {
  const { user, exported, beginExport, changed } = mount({ protectedKey: true });
  await beginExport();
  expect(dialog().queryByLabelText("Защитить файл кодовой фразой")).toBeNull();
  expect(dialog().queryByLabelText("Кодовая фраза")).toBeNull();
  expect(accept().disabled).toBe(true);
  await user.click(confirm());
  exported.mockImplementationOnce(() => {
    throw Error("Файл существует.");
  });
  await user.click(accept());
  await screen.findByText(/Файл существует/);
  expect(exported).toHaveBeenCalledExactlyOnceWith({
    ...expected,
    confirmed: true,
    mode: { kind: "preserve" },
  });
  expect(changed).not.toHaveBeenCalled();
  expect(accept().disabled).toBe(true);
  await user.click(confirm());
  await user.click(accept());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(changed).not.toHaveBeenCalled();
});
