// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HostDialog } from "./Dialogs";
import { emptyHost, type Host } from "./model";

const button = (name: string) => screen.getByRole("button", { name });
const example = { ...emptyHost, host: "lab.invalid", username: "test", label: "Лаборатория" };

function editor(profile: Partial<Host> = {}, quick = false, groups: string[] = []) {
  const user = userEvent.setup();
  const actions = {
    save: vi.fn(async (p: Host) => ({ ...p, id: "local" })),
    remove: vi.fn(),
    close: vi.fn(),
    connect: vi.fn(),
  };
  render(<HostDialog {...actions} initial={{ ...example, ...profile }} groups={groups} quick={quick} />);
  return { user, ...actions };
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
});

afterEach(() => {
  cleanup();
  clearMocks();
  vi.unstubAllGlobals();
});

it("показывает только введённый пароль и сохраняет его отдельно от профиля", async () => {
  const { user, save, connect } = editor({ id: "local", hasSecret: true });
  const input = screen.getByLabelText("Пароль SSH") as HTMLInputElement;
  expect(input.value).toBe("");
  expect((button("Показать введённое") as HTMLButtonElement).disabled).toBe(true);
  await user.type(input, " demo ");
  await user.click(button("Показать введённое"));
  expect(input.type).toBe("text");
  await user.click(screen.getByLabelText("В избранном"));
  await user.click(button("Сохранить"));
  expect(save).toHaveBeenCalledWith(
    { ...example, id: "local", hasSecret: true, favorite: true },
    " demo ",
    false,
    false,
  );
  expect(input.value).toBe("");
  expect(connect).not.toHaveBeenCalled();
});

it("может забыть пароль, не запрашивая его из хранилища", async () => {
  const { user, save } = editor({ id: "local", hasSecret: true });
  await user.click(screen.getByLabelText("Забыть пароль"));
  await user.click(button("Сохранить"));
  expect(save).toHaveBeenCalledWith(expect.anything(), null, true, false);
});

it("для разового входа передаёт пароль без сохранения профиля", async () => {
  const { user, save, connect } = editor({}, true);
  await user.type(screen.getByLabelText("Пароль SSH"), "once");
  await user.click(button("Продолжить"));
  expect(save).not.toHaveBeenCalled();
  expect(connect).toHaveBeenCalledWith(example, "once");
});

it("для разового SFTP и SSH выбирает защищённый ключ без хранения кодовой фразы в профиле", async () => {
  vi.stubGlobal("isTauri", true);
  mockIPC((cmd) => {
    if (cmd === "vault_keys")
      return [
        {
          id: "id1",
          name: "Svatix",
          encrypted: true,
          algorithm: "ssh-ed25519",
          fingerprint: "SHA256:fixture",
          revision: [11],
        },
      ];
    throw Error(cmd);
  });
  const { user, save, connect } = editor({}, true);
  await user.click(button("SSH-ключ"));
  await user.click(await screen.findByRole("button", { name: "Ключ из библиотеки" }));
  await user.click(button("Svatix"));
  const secret = screen.getByLabelText("Кодовая фраза ключа") as HTMLInputElement;
  await user.type(secret, "only-once");
  await user.click(button("Продолжить"));
  expect(secret.value).toBe("");
  expect(save).not.toHaveBeenCalled();
  expect(connect).toHaveBeenCalledWith(
    expect.objectContaining({ keyId: "id1", keyPath: null, id: "" }),
    "only-once",
  );
  expect(JSON.stringify(connect.mock.calls[0]?.[0])).not.toContain("only-once");
});

it("сохраняет пароль при переходе от разового входа к постоянному профилю", async () => {
  const { user, save, connect } = editor({}, true);
  await user.type(screen.getByLabelText("Пароль SSH"), "fixture password");
  await user.click(screen.getByLabelText("Сохранить в хостах"));
  await user.click(button("Продолжить"));
  expect(save).toHaveBeenCalledWith(example, "fixture password", false, false);
  expect(connect).toHaveBeenCalledWith({ ...example, id: "local" }, undefined);
});

it("требует выбрать файл с другого устройства и явно разрешить импорт", async () => {
  mockIPC((cmd) => {
    if (cmd === "pick_key") return "/local/key";
    throw new Error(cmd);
  });
  const { user, save } = editor({ id: "local", keyPath: "/remote/key", needsKeySelection: true });
  await user.click(button("Сохранить"));
  expect(save).not.toHaveBeenCalled();
  await user.click(button("Выберите локальный файл"));
  const check = screen.getByLabelText("Хранить копию ключа OpenSSH") as HTMLInputElement;
  expect(check.checked).toBe(false);
  await user.click(check);
  await user.type(screen.getByLabelText("Кодовая фраза ключа"), "passphrase");
  await user.click(button("Сохранить"));
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({ keyPath: "/local/key", needsKeySelection: false }),
    "passphrase",
    false,
    true,
  );
});

it("вызывает подтверждение удаления через меню сохранённого хоста", async () => {
  const { user, remove, save } = editor({ id: "local" });
  await user.click(button("Действия с хостом"));
  await user.click(button("Удалить хост"));
  expect(remove).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
});

it("не показывает подсказки при вводе группы и открывает список только по кнопке", async () => {
  const { user } = editor({}, false, ["Ops", "Support"]);
  const input = screen.getByLabelText("Группа") as HTMLInputElement;
  await user.type(input, "O");
  expect(input.autocomplete).toBe("off");
  expect(input.list).toBeNull();
  expect(screen.queryByRole("button", { name: "Ops" })).toBeNull();
  await user.click(button("Выбрать группу"));
  await user.click(button("Ops"));
  expect(input.value).toBe("Ops");
  expect(screen.queryByRole("button", { name: "Support" })).toBeNull();
});
