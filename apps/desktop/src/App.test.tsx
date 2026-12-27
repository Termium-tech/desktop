// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { clearMocks, mockIPC as ipc, mockWindows } from "@tauri-apps/api/mocks";
import { App } from "./App";
import { emptyHost, type Host } from "./model";

// Keep a real uncontrolled input mounted across tab changes. Deliberately
// never signal PTY readiness to catch a regression in login-time detection.
vi.mock("./TerminalView", () => ({
  default: ({ id, onEndedChange }: { id: string; onEndedChange: (value: boolean) => void }) => (
    <input
      aria-label={"Терминал " + id}
      onKeyDown={(e) => {
        if (e.key === "End") onEndedChange(true);
        if (e.key === "Home") onEndedChange(false);
      }}
    />
  ),
}));

function mockIPC(callback: (cmd: string, args: unknown) => unknown) {
  mockWindows("main");
  ipc((cmd, args) => {
    if (cmd === "cloud_action") return { server: "", offline: false, enabled: false };
    if (cmd.startsWith("plugin:webview|")) return;
    return callback(cmd, args);
  });
}
const example = {
  ...emptyHost,
  id: "example-id",
  label: "Лаборатория",
  host: "lab.invalid",
  username: "tester",
};
const button = (name: string) => screen.getByRole("button", { name });
beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal("isTauri", true);
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
});
afterEach(() => {
  cleanup();
  clearMocks();
  vi.unstubAllGlobals();
});

it("создаёт, отмечает и удаляет профиль без сохранения пароля", async () => {
  const user = userEvent.setup();
  const saved: Host[] = [];
  const remove = vi.fn();
  mockIPC((cmd, args) => {
    if (cmd === "hosts") return [];
    if (cmd === "save_host") {
      const { profile } = args as { profile: Host };
      saved.push(profile);
      return { ...profile, id: "demo" };
    }
    if (cmd === "delete_host") return remove(args);
    throw Error(cmd);
  });
  render(<App />);
  await screen.findByText("Начать работу");
  await user.click(button("Новый хост"));
  await user.type(screen.getByLabelText("Адрес"), "lab.invalid");
  await user.type(screen.getByLabelText("Пользователь"), "tester");
  await user.click(button("Сохранить"));
  await screen.findByText("tester@lab.invalid");
  expect(saved[0]).toEqual({
    ...emptyHost,
    username: "tester",
    host: "lab.invalid",
    label: "lab.invalid",
  });
  await user.click(screen.getByRole("button", { name: /^Изменить хост / }));
  await user.click(screen.getByLabelText("В избранном"));
  await user.click(button("Сохранить"));
  await user.click(button("Избранное"));
  expect(saved[1]?.favorite).toBe(true);
  await user.click(screen.getByRole("button", { name: /^Изменить хост / }));
  await user.click(button("Действия с хостом"));
  await user.click(button("Удалить хост"));
  await user.click(button("Удалить"));
  expect(remove).toHaveBeenCalledWith({ id: "demo" });
  await waitFor(() => expect(screen.queryByText("tester@lab.invalid")).toBeNull());
});

it("при смене ключа не показывает пароль и не отправляет авторизацию", async () => {
  const user = userEvent.setup();
  const log: string[] = [];
  mockIPC((cmd) => {
    log.push(cmd);
    if (cmd === "hosts") return [example];
    if (cmd === "known_systems") return {};
    if (cmd === "verify_server") return { current: "SHA256:new", saved: "SHA256:previous" };
    throw Error(cmd);
  });
  render(<App />);
  const tile = await screen.findByText("Лаборатория");
  await user.click(tile);
  expect(log).toEqual(["hosts", "known_systems"]);
  expect(screen.queryByTitle("Открыть SFTP")).toBeNull();
  expect(screen.queryByTitle("Удалить хост")).toBeNull();
  await user.dblClick(tile);
  await screen.findByText("Ключ сервера изменился");
  expect(screen.queryByLabelText("Пароль SSH")).toBeNull();
  expect(screen.getByText("SHA256:previous")).toBeTruthy();
  expect(log).toEqual(["hosts", "known_systems", "verify_server"]);
});

it("запрашивает доверие при первом входе и передаёт файл через SFTP без запуска shell", async () => {
  const user = userEvent.setup();
  const calls: string[] = [];
  let finish!: () => void;
  const sent = vi.fn(
    (_args: unknown) =>
      new Promise<void>((done) => {
        finish = done;
      }),
  );
  mockIPC((cmd, args) => {
    calls.push(cmd);
    switch (cmd) {
      case "hosts":
        return [example];
      case "known_systems":
        return {};
      case "identify_system":
        expect(args).toEqual({ id: "connection42", filesOnly: true });
        return "ubuntu";
      case "verify_server":
        return { current: "SHA256:sample", saved: null };
      case "open_ssh":
        expect(args).toMatchObject({ detectOs: true, filesOnly: true });
        return { id: "connection42", system: "" };
      case "local_folder":
        return {
          path: "Downloads",
          entries: [{ name: "notes.md", directory: false, size: 23, modified: null }],
        };
      case "remote_folder":
        return { path: "/home/tester", entries: [] };
      case "exchange_files":
        return sent(args).then(() => ({ sent: 1, count: 1, errors: [], moved: false, stopped: false }));
      default:
        throw Error(cmd);
    }
  });
  render(<App />);
  await user.click(button("SFTP"));
  await user.dblClick(await screen.findByText("Лаборатория"));
  const modal = within(await screen.findByRole("region", { name: "Подключение" }));
  await modal.findByText("Первое подключение");
  expect(calls).not.toContain("open_ssh");
  expect(calls).not.toContain("identify_system");
  await user.click(modal.getByRole("button", { name: "Сохранить и продолжить" }));
  await user.type(modal.getByLabelText("Пароль SSH"), "fake");
  await user.click(modal.getByRole("button", { name: "Подключиться" }));
  await user.click(await screen.findByText("notes.md"));
  await waitFor(() =>
    expect(within(button("Лаборатория · SFTP")).getByRole("img", { name: "Ubuntu" })).toBeTruthy(),
  );
  expect(calls.indexOf("identify_system")).toBeGreaterThan(calls.indexOf("remote_folder"));
  await user.click(button("Отправить"));
  const close = button("Закрыть Лаборатория · SFTP") as HTMLButtonElement;
  expect(close.disabled).toBe(true);
  await user.click(close);
  expect(calls).not.toContain("close_session");
  finish();
  await screen.findByText(/Передан файл notes.md/);
  expect(close.disabled).toBe(false);
  expect(sent).toHaveBeenCalledWith({
    request: {
      owner: "connection42",
      token: expect.any(String),
      style: "parentheses",
      child: null,
      location: { id: "connection42", local: false, dir: "/home/tester" },
      source: {
        kind: "panels",
        location: { id: "connection42", local: true, dir: "Downloads" },
        items: [expect.objectContaining({ name: "notes.md" })],
      },
    },
    progress: expect.anything(),
  });
  await user.click(screen.getByTitle("Все хосты"));
  await user.click(button("История"));
  expect(screen.getByTitle("ОС · Ubuntu")).toBeTruthy();
  expect(screen.getByText("tester@lab.invalid")).toBeTruthy();
  await user.click(
    within(screen.getByRole("navigation", { name: "Сеансы" })).getByRole("button", {
      name: "Лаборатория · SFTP",
    }),
  );
  expect(screen.getByRole("region", { name: "Этот компьютер" })).toBeTruthy();
  expect(calls).not.toContain("start_terminal");
});

it("открывает выбранного родителя из меню длинного пути SFTP", async () => {
  const user = userEvent.setup();
  const path = ["C:", "Users", "Example", "Projects"];
  const requests = vi.fn();
  mockIPC((cmd, args) => {
    if (cmd === "hosts") return [{ ...example, hasSecret: true }];
    if (cmd === "verify_server") return { current: "SHA256:fixture", saved: "SHA256:fixture" };
    if (cmd === "open_ssh") return { id: "test-folders", system: "" };
    if (cmd === "remote_folder") return { path: "/home/tester", entries: [] };
    if (cmd === "local_folder") {
      const { path: address } = args as { path: string | null };
      requests(address);
      return { path: address ?? path.join("\\"), entries: [] };
    }
    throw Error(cmd);
  });
  render(<App />);
  await user.click(button("SFTP"));
  await user.dblClick(await screen.findByText("Лаборатория"));
  const menu = await screen.findByLabelText("Родительские папки · Этот компьютер");
  await user.click(menu);
  await user.click(screen.getByRole("button", { name: "C:\\Users" }));
  await waitFor(() => expect(requests.mock.calls).toEqual([[null], ["C:\\Users"]]));
  expect(screen.getByTitle("C:\\Users")).toBeTruthy();
});

it("после обрыва SFTP заново проверяет сервер и запрашивает пароль", async () => {
  const user = userEvent.setup();
  const verify = vi.fn(() => ({ current: "SHA256:sample", saved: "SHA256:sample" }));
  mockIPC((cmd) => {
    if (cmd === "hosts") return [example];
    if (cmd === "verify_server") return verify();
    if (cmd === "open_ssh") return { id: "closed", system: "" };
    if (cmd === "local_folder") return null;
    if (cmd === "remote_folder") throw Error("Сеанс завершён");
    throw Error(cmd);
  });
  render(<App />);
  await user.click(button("SFTP"));
  await user.dblClick(await screen.findByText("Лаборатория"));
  await user.type(await screen.findByLabelText("Пароль SSH"), "fake");
  await user.click(
    within(screen.getByRole("region", { name: "Подключение" })).getByRole("button", {
      name: "Подключиться",
    }),
  );
  await user.click(await screen.findByText("Подключиться заново"));
  expect(((await screen.findByLabelText("Пароль SSH")) as HTMLInputElement).value).toBe("");
  expect(verify).toHaveBeenCalledTimes(2);
});

it("открывает группы, ключи и отпечатки из локального хранилища без сетевого входа", async () => {
  const user = userEvent.setup();
  const calls: string[] = [];
  mockIPC((cmd) => {
    calls.push(cmd);
    if (cmd === "hosts")
      return [
        { ...example, group: "Staging", keyPath: "/example/id_test" },
        { ...example, id: "second", label: "Тестовый", host: "other.invalid" },
      ];
    if (cmd === "known_hosts") return { "example-id": "SHA256:demo" };
    if (cmd === "vault_keys") return [sampleKey];
    if (cmd === "known_systems") return { "example-id": "windows-server" };
    throw Error(cmd);
  });
  render(<App />);
  await screen.findByText("Лаборатория");
  await user.click(button("Группы"));
  await user.click(within(screen.getByRole("main")).getByText("Staging"));
  expect(screen.queryByText("Тестовый")).toBeNull();
  expect(screen.getByText("Лаборатория")).toBeTruthy();
  await user.click(button("Ключи"));
  await screen.findByText("Svatix");
  expect(screen.queryByText("/example/id_test")).toBeNull();
  expect(screen.queryByText("Лаборатория")).toBeNull();
  expect(screen.queryByText("Добавить хост")).toBeNull();
  expect(screen.queryByText("SFTP")).toBeNull();
  expect(screen.queryByText("SSH")).toBeNull();
  await user.click(button("Известные хосты"));
  await screen.findByText("SHA256:demo");
  expect(screen.queryByText("Тестовый")).toBeNull();
  expect(screen.getByRole("img", { name: "Windows Server" })).toBeTruthy();
  expect(calls).toEqual(["hosts", "known_systems", "vault_keys", "known_hosts"]);
});

it("поиск использует сохранённую ОС вместо догадки по названию профиля", async () => {
  const user = userEvent.setup();
  const seen: string[] = [];
  mockIPC((cmd) => {
    seen.push(cmd);
    if (cmd === "hosts")
      return [
        { ...example, label: "Ubuntu Test" },
        { ...example, id: "second", host: "other.invalid", label: "Build Agent" },
      ];
    if (cmd === "known_systems") return { "example-id": "debian", second: "windows-server" };
    throw Error(cmd);
  });
  render(<App />);
  await screen.findByTitle("ОС · Debian");
  expect(screen.queryByTitle("ОС · Ubuntu")).toBeNull();
  const search = screen.getByRole("combobox");
  await user.type(search, "os:windows");
  expect(screen.getByText("Build Agent")).toBeTruthy();
  expect(screen.queryByText("Ubuntu Test")).toBeNull();
  await user.clear(search);
  await user.type(search, "ос:debian");
  expect(screen.queryByText("Build Agent")).toBeNull();
  expect(screen.getByTitle("ОС · Debian")).toBeTruthy();
  expect(seen).toEqual(["hosts", "known_systems"]);
});

it("не выполняет автоопределение при сохранённом запрете, в том числе в SFTP", async () => {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => (key === "terminal" ? JSON.stringify({ detectOS: false }) : null),
    setItem: vi.fn(),
  });
  const user = userEvent.setup();
  const commands: string[] = [];
  mockIPC((cmd, args) => {
    commands.push(cmd);
    if (cmd === "hosts") return [{ ...example, hasSecret: true }];
    if (cmd === "verify_server") return { current: "pin", saved: "pin" };
    if (cmd === "open_ssh") {
      expect(args).toMatchObject({ detectOs: false, filesOnly: true });
      return { id: "disabled", system: "" };
    }
    if (cmd === "local_folder") return null;
    if (cmd === "remote_folder") return { path: "/home/tester", entries: [] };
    throw Error(cmd);
  });
  render(<App />);
  await user.click(button("SFTP"));
  await user.dblClick(await screen.findByText("Лаборатория"));
  await screen.findByTitle("/home/tester");
  expect(commands).not.toContain("known_systems");
  expect(commands).not.toContain("identify_system");
});

it("ищет в каталоге и открывает быстрое подключение с адресом и портом", async () => {
  const user = userEvent.setup();
  mockIPC((cmd) => {
    if (cmd === "hosts") return [example];
    throw Error(cmd);
  });
  render(<App />);
  await screen.findByText("Лаборатория");
  await user.keyboard("{Control>}k{/Control}");
  const find = screen.getByRole("combobox", { name: "Поиск хостов" });
  expect(document.activeElement).toBe(find);
  await user.type(find, "ssh user@demo.invalid:2323");
  expect(screen.queryByText("Лаборатория")).toBeNull();
  await user.keyboard("{Enter}");
  expect((screen.getByLabelText("Адрес") as HTMLInputElement).value).toBe("demo.invalid");
  expect((screen.getByLabelText("Пользователь") as HTMLInputElement).value).toBe("user");
  expect((screen.getByLabelText("Порт") as HTMLInputElement).value).toBe("2323");
});

it("не передаёт сохранённый пароль до подтверждения замены и закрывает опоздавший сеанс", async () => {
  const user = userEvent.setup();
  let resolve!: (id: string) => void;
  const auth = vi.fn((_args: unknown) => new Promise<string>((done) => (resolve = done)));
  const end = vi.fn();
  mockIPC((cmd, args) => {
    if (cmd === "hosts") return [{ ...example, hasSecret: true }];
    if (cmd === "verify_server") return { current: "SHA256:new", saved: "SHA256:old" };
    if (cmd === "open_ssh") return auth(args).then((id) => ({ id, system: "ubuntu" }));
    if (cmd === "close_session") return end(args);
    throw Error(cmd);
  });
  render(<App />);
  await user.dblClick(await screen.findByText("Лаборатория"));
  const confirm = await screen.findByRole("button", { name: "Заменить и продолжить" });
  expect((confirm as HTMLButtonElement).disabled).toBe(true);
  expect(auth).not.toHaveBeenCalled();
  await user.click(screen.getByLabelText("Я проверил новый отпечаток"));
  await user.click(confirm);
  expect(auth).toHaveBeenCalledWith(
    expect.objectContaining({
      useSaved: true,
      secret: "",
      replaceFingerprint: "SHA256:old",
      fingerprint: "SHA256:new",
    }),
  );
  await user.click(button("Закрыть"));
  resolve("cancelled");
  await waitFor(() => expect(end).toHaveBeenCalledWith({ id: "cancelled" }));
});

it("открывает настройки через меню и меняет размер независимо от шрифта терминала", async () => {
  const user = userEvent.setup();
  mockIPC((cmd) => {
    if (cmd === "hosts") return [example];
    throw Error(cmd);
  });
  render(<App />);
  await screen.findByText("Лаборатория");
  await user.click(button("Настройки"));
  await screen.findByRole("dialog", { name: "Настройки" }, { timeout: 4000 });
  await user.click(button("Основные"));
  const select = screen.getByRole("combobox", { name: "Размер интерфейса" }) as HTMLSelectElement;
  expect(select.value).toBe("Large");
  await user.selectOptions(select, "Giant");
  expect(select.value).toBe("Giant");
  expect(localStorage.setItem).toHaveBeenCalled();
});

it("использует сохранённый пароль автоматически только при совпадении отпечатка и не передаёт версию в SSH", async () => {
  const user = userEvent.setup();
  const open = vi.fn();
  const cancel = vi.fn();
  mockIPC((cmd, args) => {
    if (cmd === "hosts") return [{ ...example, hasSecret: true, revision: [73, 94] }];
    if (cmd === "verify_server") return { current: "SHA256:ok", saved: "SHA256:ok" };
    if (cmd === "open_ssh") {
      open(args);
      return new Promise(() => {});
    }
    if (cmd === "cancel_ssh") return cancel(args);
    throw Error(cmd);
  });
  render(<App />);
  await user.dblClick(await screen.findByText("Лаборатория"));
  await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({
      profile: { ...example, hasSecret: true },
      secret: "",
      useSaved: true,
      remember: false,
      postQuantum: false,
      keepAlive: 30,
      termType: "xterm-256color",
    }),
  );
  await user.click(button("Закрыть"));
  expect(cancel).toHaveBeenCalledWith({ attemptId: open.mock.calls[0]![0].attemptId });
});

it.each([true, false])(
  "обновляет значок ранее сохранённого сервера по ПКМ без открытия сеанса, определение включено = %s",
  async (enabled) => {
    const user = userEvent.setup();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => (key === "terminal" ? JSON.stringify({ detectOS: enabled }) : null),
      setItem: vi.fn(),
    });
    const commands: string[] = [];
    const refresh = vi.fn();
    mockIPC((cmd, args) => {
      commands.push(cmd);
      if (cmd === "hosts") return [{ ...example, revision: [12, 34] }];
      if (cmd === "known_systems") return {};
      if (cmd === "refresh_profile_system") {
        refresh(args);
        return "ubuntu";
      }
      throw Error(cmd);
    });
    render(<App />);
    const old = await screen.findByText("Лаборатория");
    expect(refresh).not.toHaveBeenCalled();
    expect(fireEvent.contextMenu(old, { button: 2 })).toBe(false);
    await user.click(
      screen.getByRole("menuitem", { name: enabled ? "Определить ОС" : "Включить и определить ОС" }),
    );
    await screen.findByTitle("ОС · Ubuntu");
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ profile: example, postQuantum: false });
    expect(commands).not.toContain("open_ssh");
    expect(commands).not.toContain("verify_server");
    fireEvent.contextMenu(old, { button: 2 });
    expect(screen.getByRole("menuitem", { name: "Обновить сведения об ОС" })).toBeTruthy();
  },
);

it("проверяет пропущенные ОС по одной на адрес и порт, выбирает профиль с паролем и продолжает после ошибки", async () => {
  const user = userEvent.setup();
  const checked: string[] = [];
  mockIPC((cmd, args) => {
    if (cmd === "hosts")
      return [
        example,
        {
          ...example,
          host: "LAB.invalid",
          username: "second",
          label: "Лаборатория №2",
          id: "saved",
          hasSecret: true,
        },
        { ...example, host: "stable.invalid", label: "Стабильный", id: "known" },
        { ...example, port: 2200, label: "Отдельный порт", id: "changed" },
      ];
    if (cmd === "known_systems") return { known: "debian", changed: "linux" };
    if (cmd === "refresh_profile_system") {
      const { profile } = args as { profile: Host };
      checked.push(profile.id);
      if (profile.id === "saved") throw Error("Изменился отпечаток");
      return "ubuntu";
    }
    throw Error(cmd);
  });
  render(<App />);
  await screen.findByTitle("ОС · Debian");
  await user.click(button("Настройки"));
  await screen.findByRole("dialog", { name: "Настройки" }, { timeout: 4000 });
  await user.click(button("Терминал"));
  expect(checked).toEqual([]);
  await user.click(button("Определить недостающие ОС · 2"));
  await screen.findByText("Определено 1 из 2");
  expect(checked).toEqual(["saved", "changed"]);
  expect(button("Определить недостающие ОС · 1")).toBeTruthy();
  await user.click(screen.getByText("Без результата · 1"));
  expect(screen.getByText(/Лаборатория №2.*Изменился отпечаток/)).toBeTruthy();
});

it("не вызывает системное меню на пустом месте и даёт собственные действия для полей ввода", async () => {
  const user = userEvent.setup();
  mockIPC((cmd) => {
    if (cmd === "hosts") return [example];
    if (cmd === "known_systems") return {};
    throw Error(cmd);
  });
  render(<App />);
  await screen.findByText("Лаборатория");
  expect(fireEvent.contextMenu(screen.getByRole("main"))).toBe(false);
  expect(screen.queryByRole("menu")).toBeNull();
  const search = screen.getByRole("combobox") as HTMLInputElement;
  await user.type(search, "lab");
  expect(fireEvent.contextMenu(search, { button: 2 })).toBe(false);
  const menu = within(screen.getByRole("menu", { name: "Редактирование текста" }));
  await user.click(menu.getByRole("menuitem", { name: "Выделить всё" }));
  expect(search.selectionStart).toBe(0);
  expect(search.selectionEnd).toBe(3);
  expect(screen.queryByRole("menu")).toBeNull();
});

it("показывает ОС сразу при входе и сохраняет две независимые вкладки при повторных переходах", async () => {
  const user = userEvent.setup();
  const calls: string[] = [];
  const closed = vi.fn();
  mockIPC((cmd, args) => {
    calls.push(cmd);
    if (cmd === "hosts") return [{ ...example, hasSecret: true }];
    if (cmd === "known_systems") return {};
    if (cmd === "verify_server") return { current: "match", saved: "match" };
    if (cmd === "open_ssh") {
      expect(args).toMatchObject({ detectOs: true, filesOnly: false });
      return { id: "shell-1", system: "ubuntu" };
    }
    if (cmd === "open_companion") {
      expect(args).toEqual({ id: "shell-1" });
      return "files-1";
    }
    if (cmd === "remote_folder") {
      expect(args).toMatchObject({ id: "files-1" });
      return { path: "/srv", entries: [] };
    }
    if (cmd === "local_folder") return { path: "Downloads", entries: [] };
    if (cmd === "close_session") return closed(args);
    throw Error(cmd);
  });
  render(<App />);
  await user.dblClick(await screen.findByText(example.label));
  const shell = await screen.findByLabelText("Терминал shell-1");
  await user.type(shell, "draft");
  const shellTab = button("Лаборатория · SSH");
  expect(within(shellTab).getByRole("img", { name: "Ubuntu" })).toBeTruthy();
  expect(shellTab.querySelector(".session-badge .lucide-terminal")).toBeTruthy();
  await user.click(button("SFTP"));
  await screen.findByTitle("/srv");
  const filesTab = button("Лаборатория · SFTP");
  expect(within(filesTab).getByRole("img", { name: "Ubuntu" })).toBeTruthy();
  expect(filesTab.querySelector(".session-badge .lucide-folder")).toBeTruthy();
  await user.click(screen.getByTitle("Свернуть панель"));
  expect(document.querySelectorAll(".folded .session-mark")).toHaveLength(2);
  await user.click(button("Терминал"));
  expect((screen.getByLabelText("Терминал shell-1") as HTMLInputElement).value).toBe("draft");
  await user.click(button("SFTP"));
  expect(filesTab.getAttribute("aria-current")).toBe("page");
  expect(screen.getByTitle("/srv")).toBeTruthy();
  await user.click(screen.getByTitle("Все хосты"));
  expect(screen.getByTitle("ОС · Ubuntu")).toBeTruthy();
  await user.click(button("SFTP"));
  await user.dblClick(within(screen.getByRole("option")).getByText(example.label));
  expect(filesTab.getAttribute("aria-current")).toBe("page");
  expect(calls.filter((v) => v === "open_ssh")).toHaveLength(1);
  expect(calls.filter((v) => v === "open_companion")).toHaveLength(1);
  expect(calls.filter((v) => v === "remote_folder")).toHaveLength(1);
  expect(calls).not.toContain("identify_system");
  expect(calls).not.toContain("refresh_profile_system");
  await user.click(button("Закрыть Лаборатория · SFTP"));
  expect(closed).toHaveBeenCalledWith({ id: "files-1" });
  expect(closed).toHaveBeenCalledTimes(1);
  expect(shellTab.getAttribute("aria-current")).toBe("page");
  expect((shell as HTMLInputElement).value).toBe("draft");
});

const sampleKey = {
  id: "identity-1",
  name: "Svatix",
  algorithm: "ssh-ed25519",
  fingerprint: "SHA256:fixture",
  publicKey: "ssh-ed25519 public-fixture",
  encrypted: false,
  revision: [73, 5],
};

it("создаёт самостоятельный ключ, копирует только публичную часть, переименовывает и удаляет с подтверждением", async () => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  let keys: (typeof sampleKey)[] = [];
  const add = vi.fn();
  const remove = vi.fn();
  const rename = vi.fn();
  mockIPC((cmd, args) => {
    if (cmd === "hosts") return [];
    if (cmd === "vault_keys") return keys;
    if (cmd === "add_vault_key") {
      add(args);
      keys = [sampleKey];
      return sampleKey.id;
    }
    if (cmd === "rename_vault_key") {
      rename(args);
      keys = [{ ...sampleKey, name: "Lab", revision: [22, 1] }];
      return;
    }
    if (cmd === "delete_vault_key") {
      remove(args);
      keys = [];
      return;
    }
    throw Error(cmd);
  });
  render(<App />);
  await user.click(button("Ключи"));
  await screen.findByText("Один ключ для нескольких хостов");
  await user.click(button("Добавить ключ"));
  await user.click(button("Создать Ed25519"));
  await user.type(screen.getByLabelText("Название ключа"), "Svatix");
  await user.click(button("Создать ключ"));
  await screen.findByText(sampleKey.fingerprint);
  expect(add).toHaveBeenCalledWith({ name: "Svatix", source: { kind: "generate" } });
  await user.click(button("Скопировать публичный ключ · Svatix"));
  expect(copy).toHaveBeenCalledWith(sampleKey.publicKey);
  await user.click(button("Переименовать"));
  await user.clear(screen.getByLabelText("Название ключа"));
  await user.type(screen.getByLabelText("Название ключа"), "Lab");
  await user.click(button("Сохранить"));
  await screen.findByText("Lab");
  expect(rename).toHaveBeenCalledWith({ name: "Lab", expected: [73, 5], id: sampleKey.id });
  await user.click(button("Удалить"));
  expect(remove).not.toHaveBeenCalled();
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Удалить" }));
  await screen.findByText("Один ключ для нескольких хостов");
  expect(remove).toHaveBeenCalledWith({ id: sampleKey.id, expected: [22, 1] });
  copy.mockRestore();
});

it("выбирает ключ OpenSSH через системный диалог, показывает привязки и не удаляет используемый ключ", async () => {
  const user = userEvent.setup();
  const add = vi.fn();
  const remove = vi.fn();
  const path = "C:\\work\\id_test";
  let added = false;
  mockIPC((cmd, args) => {
    if (cmd === "hosts")
      return [
        { ...example, keyId: sampleKey.id },
        { ...example, host: "other.invalid", id: "other", label: "Тестовый", keyId: sampleKey.id },
      ];
    if (cmd === "known_systems") return {};
    if (cmd === "vault_keys") return added ? [sampleKey] : [];
    if (cmd === "pick_vault_key")
      return {
        path,
        encrypted: false,
        algorithm: sampleKey.algorithm,
        fingerprint: sampleKey.fingerprint,
      };
    if (cmd === "delete_vault_key") return remove(args);
    if (cmd === "add_vault_key") {
      added = true;
      add(args);
      return sampleKey.id;
    }
    throw Error(cmd);
  });
  render(<App />);
  await screen.findByText("Лаборатория");
  await user.click(button("Ключи"));
  await user.click(await screen.findByRole("button", { name: "Добавить ключ" }));
  await user.type(screen.getByLabelText("Название ключа"), "Svatix");
  await user.click(button("Выбрать приватный ключ OpenSSH"));
  await user.click(button("Импортировать"));
  await screen.findByText("2 хоста");
  expect(add).toHaveBeenCalledWith({
    name: "Svatix",
    source: { kind: "file", path, fingerprint: sampleKey.fingerprint },
  });
  expect((button("Удалить") as HTMLButtonElement).disabled).toBe(true);
  await user.click(button("Удалить"));
  expect(remove).not.toHaveBeenCalled();
  await user.type(screen.getByLabelText("Поиск ключей"), "other");
  expect(screen.getByText("Ключи не найдены")).toBeTruthy();
  await user.clear(screen.getByLabelText("Поиск ключей"));
  await user.type(screen.getByLabelText("Поиск ключей"), "fixture");
  await user.click(screen.getByText("Тестовый"));
  expect((screen.getByLabelText("Адрес") as HTMLInputElement).value).toBe("other.invalid");
  expect((await screen.findByRole("button", { name: "Ключ из библиотеки" })).textContent).toContain(
    "Svatix",
  );
});

it("подставляет сохранённый ключ в новый профиль и входит без передачи приватного ключа в окно", async () => {
  const user = userEvent.setup();
  const saved = vi.fn();
  const auth = vi.fn();
  mockIPC((cmd, args) => {
    if (cmd === "hosts") return [];
    if (cmd === "vault_keys") return [sampleKey];
    if (cmd === "known_systems") return {};
    if (cmd === "save_host") {
      const { profile } = args as { profile: Host };
      saved(args);
      return { ...profile, id: "saved" };
    }
    if (cmd === "verify_server") return { current: "pin", saved: "pin" };
    if (cmd === "open_ssh") {
      auth(args);
      return { id: "with-key", system: "debian" };
    }
    throw Error(cmd);
  });
  render(<App />);
  await user.click(button("Новый хост"));
  await user.type(screen.getByLabelText("Адрес"), "test.invalid");
  await user.type(screen.getByLabelText("Пользователь"), "demo");
  await user.type(screen.getByLabelText("Пароль SSH"), "discard-on-switch");
  await user.click(button("SSH-ключ"));
  await user.click(await screen.findByRole("button", { name: "Ключ из библиотеки" }));
  await user.click(button("Svatix"));
  expect(screen.queryByLabelText("Кодовая фраза ключа")).toBeNull();
  await user.click(button("Сохранить"));
  expect(saved).toHaveBeenCalledWith(
    expect.objectContaining({
      profile: expect.objectContaining({ keyId: sampleKey.id, keyPath: null }),
      embedKey: false,
      secret: null,
    }),
  );
  await user.dblClick(await screen.findByText("demo@test.invalid"));
  await screen.findByLabelText("Терминал with-key");
  expect(auth).toHaveBeenCalledWith(
    expect.objectContaining({
      profile: expect.objectContaining({ keyId: sampleKey.id }),
      secret: "",
      useSaved: false,
    }),
  );
  expect(JSON.stringify(auth.mock.calls)).not.toContain("public-fixture");
});

function confirmLiveTabs() {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => (key === "terminal" ? JSON.stringify({ confirmClose: true }) : null),
    setItem: vi.fn(),
  });
}

it("оставляет завершённый терминал с выводом, убирает устаревший диалог и закрывает вкладку сразу", async () => {
  confirmLiveTabs();
  const user = userEvent.setup();
  const closed = vi.fn();
  mockIPC((cmd, args) => {
    if (cmd === "hosts") return [];
    if (cmd === "open_local") return "local-id";
    if (cmd === "close_session") return closed(args);
    throw Error(cmd);
  });
  render(<App />);
  await user.click(button("Локальный терминал"));
  const terminal = await screen.findByLabelText("Терминал local-id");
  await user.type(terminal, "последняя строка");
  await user.click(button("Закрыть PowerShell"));
  expect(screen.getByText("Закрыть сеанс?")).toBeTruthy();
  fireEvent.keyDown(terminal, { key: "End" });
  expect(screen.queryByRole("dialog")).toBeNull();
  const tab = button("PowerShell · Сеанс завершён");
  expect(tab.closest(".live-tab")?.getAttribute("data-ended")).toBe("true");
  expect(tab.title).toContain("Сеанс завершён");
  expect(closed).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue("последняя строка")).toBe(terminal);
  fireEvent.keyDown(terminal, { key: "Home" });
  expect(button("PowerShell").closest(".live-tab")?.hasAttribute("data-ended")).toBe(false);
  await user.click(button("Закрыть PowerShell"));
  await user.click(button("Отмена"));
  fireEvent.keyDown(terminal, { key: "End" });
  await user.click(button("Закрыть вкладку"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByLabelText("Терминал local-id")).toBeNull();
  expect(closed).toHaveBeenCalledExactlyOnceWith({ id: "local-id" });
});

it("не возвращается в завершённую SSH-вкладку из SFTP и отличает выход из shell от разрыва связи", async () => {
  confirmLiveTabs();
  const user = userEvent.setup();
  const closed = vi.fn();
  let disconnect!: (value: boolean) => void;
  const monitor = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        disconnect = resolve;
      }),
  );
  let pairs = 0;
  mockIPC((cmd, args) => {
    if (cmd === "hosts") return [{ ...example, hasSecret: true }];
    if (cmd === "known_systems") return {};
    if (cmd === "verify_server") return { current: "pin", saved: "pin" };
    if (cmd === "open_ssh") return { id: "initial", system: "ubuntu" };
    if (cmd === "open_companion") return "peer-" + ++pairs;
    if (cmd === "remote_folder") return { path: "/var/www", entries: [] };
    if (cmd === "local_folder") return null;
    if (cmd === "wait_for_disconnect") return monitor();
    if (cmd === "close_session") return closed(args);
    throw Error(cmd);
  });
  render(<App />);
  await user.dblClick(await screen.findByText("tester@lab.invalid"));
  const first = await screen.findByLabelText("Терминал initial");
  await user.click(button("SFTP"));
  await screen.findByTitle("/var/www");
  fireEvent.keyDown(first, { key: "End" });
  const finished = button("Лаборатория · SSH · Сеанс завершён").closest(".live-tab")!;
  expect(finished.hasAttribute("data-ended")).toBe(true);
  expect(button("Лаборатория · SFTP").getAttribute("aria-current")).toBe("page");
  expect(closed).not.toHaveBeenCalled();
  await user.click(button("Терминал"));
  await screen.findByLabelText("Терминал peer-2");
  expect(button("Лаборатория · SSH").getAttribute("aria-current")).toBe("page");
  expect(monitor).toHaveBeenCalledTimes(1);
  await user.click(
    within(finished as HTMLElement).getByRole("button", { name: "Закрыть Лаборатория · SSH" }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(closed).toHaveBeenCalledExactlyOnceWith({ id: "initial" });
  disconnect(true);
  await user.click(await screen.findByRole("button", { name: "Лаборатория · SFTP · Сеанс завершён" }));
  await screen.findByText("Сеанс SFTP завершён");
  await user.click(button("Терминал"));
  await user.click(button("SFTP"));
  await screen.findByRole("button", { name: "Лаборатория · SFTP" });
  expect(pairs).toBe(3);
  const old = button("Лаборатория · SFTP · Сеанс завершён").closest<HTMLElement>(".live-tab")!;
  await user.click(within(old).getByRole("button", { name: "Закрыть Лаборатория · SFTP" }));
  expect(closed).toHaveBeenLastCalledWith({ id: "peer-1" });
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.click(button("Закрыть Лаборатория · SSH"));
  expect(screen.getByText("Закрыть сеанс?")).toBeTruthy();
});

it("из общих файлов возвращает в последний вызвавший их терминал, а локальные вкладки не объединяет", async () => {
  const user = userEvent.setup();
  let opened = 0;
  let paired = 0;
  const closed = vi.fn();
  mockIPC((cmd, args) => {
    if (cmd === "hosts") return [{ ...example, hasSecret: true }];
    if (cmd === "known_systems") return {};
    if (cmd === "verify_server") return { current: "pin", saved: "pin" };
    if (cmd === "open_ssh") return { id: "ssh-" + ++opened, system: "ubuntu" };
    if (cmd === "open_companion") return "f-" + ++paired;
    if (cmd === "remote_folder") return { path: "/var/www", entries: [] };
    if (cmd === "local_folder") return null;
    if (cmd === "close_session") return closed(args);
    throw Error(cmd);
  });
  render(<App />);
  const connectHost = async () => user.dblClick(await screen.findByText("tester@lab.invalid"));
  await connectHost();
  await screen.findByLabelText("Терминал ssh-1");
  await user.click(button("SFTP"));
  await screen.findByTitle("/var/www");
  await user.click(screen.getByTitle("Все хосты"));
  await user.dblClick(within(screen.getByRole("option")).getByText("Лаборатория"));
  await screen.findByLabelText("Терминал ssh-2");
  const shells = screen.getAllByRole("button", { name: "Лаборатория · SSH" });
  expect(shells).toHaveLength(2);
  await user.click(button("SFTP"));
  expect(button("Лаборатория · SFTP").getAttribute("aria-current")).toBe("page");
  await user.click(button("Терминал"));
  expect(shells[1]!.getAttribute("aria-current")).toBe("page");
  await user.click(button("SFTP"));
  await user.click(button("Закрыть Лаборатория · SFTP"));
  expect(shells[1]!.getAttribute("aria-current")).toBe("page");
  expect(closed).toHaveBeenCalledWith({ id: "f-1" });
  expect(opened).toBe(2);
  expect(paired).toBe(1);
});

it("при медленном открытии SFTP уже показывает ОС и не создаёт дубликат ожидающей вкладки", async () => {
  const user = userEvent.setup();
  let ready!: (value: string) => void;
  const pair = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        ready = resolve;
      }),
  );
  mockIPC((cmd) => {
    if (cmd === "hosts") return [{ ...example, hasSecret: true }];
    if (cmd === "known_systems") return {};
    if (cmd === "verify_server") return { current: "pin", saved: "pin" };
    if (cmd === "open_ssh") return { id: "origin", system: "debian" };
    if (cmd === "open_companion") return pair();
    if (cmd === "remote_folder") return new Promise(() => {});
    if (cmd === "local_folder") return null;
    throw Error(cmd);
  });
  render(<App />);
  await user.dblClick(await screen.findByText("Лаборатория"));
  await screen.findByLabelText("Терминал origin");
  await user.click(button("SFTP"));
  await user.click(button("Лаборатория · SSH"));
  await user.click(button("SFTP"));
  expect(pair).toHaveBeenCalledTimes(1);
  ready("loading");
  await screen.findByText("Открываем каталоги…");
  expect(within(button("Лаборатория · SFTP")).getByRole("img", { name: "Debian" })).toBeTruthy();
  await user.click(screen.getByTitle("Все хосты"));
  expect(screen.getByTitle("ОС · Debian")).toBeTruthy();
});

it("после замены отпечатка не переходит к файлам прежнего сервера и не наследует его ОС", async () => {
  const user = userEvent.setup();
  let opened = 0;
  let finishDetection!: (os: string) => void;
  const newCheck = new Promise<string>((resolve) => {
    finishDetection = resolve;
  });
  const companion = vi.fn((_args: unknown) => "new-files");
  mockIPC((cmd, args) => {
    if (cmd === "hosts") return [{ ...example, hasSecret: true }];
    if (cmd === "known_systems") return { "example-id": "ubuntu" };
    if (cmd === "verify_server") return { current: opened ? "new" : "old", saved: "old" };
    if (cmd === "open_ssh")
      return ++opened === 1 ? { id: "old-files", system: "ubuntu" } : { id: "new-ssh", system: "" };
    if (cmd === "open_companion") return companion(args);
    if (cmd === "local_folder") return null;
    if (cmd === "remote_folder")
      return { path: (args as { id: string }).id === "old-files" ? "/old" : "/new", entries: [] };
    if (cmd === "identify_system") return newCheck;
    throw Error(cmd);
  });
  render(<App />);
  await screen.findByTitle("ОС · Ubuntu");
  await user.click(button("SFTP"));
  await user.dblClick(await screen.findByText("Лаборатория"));
  await screen.findByTitle("/old");
  const old = button("Лаборатория · SFTP");
  await user.click(screen.getByTitle("Все хосты"));
  await user.click(button("SSH"));
  await user.dblClick(within(screen.getByRole("option")).getByText("Лаборатория"));
  await user.click(await screen.findByLabelText("Я проверил новый отпечаток"));
  await user.click(button("Заменить и продолжить"));
  await screen.findByLabelText("Терминал new-ssh");
  expect(within(old).getByRole("img", { name: "Ubuntu" })).toBeTruthy();
  expect(within(button("Лаборатория · SSH")).queryByRole("img")).toBeNull();
  await user.click(button("SFTP"));
  await screen.findByTitle("/new");
  expect(companion).toHaveBeenCalledExactlyOnceWith({ id: "new-ssh" });
  expect(screen.getAllByRole("button", { name: "Лаборатория · SFTP" })).toHaveLength(2);
  finishDetection("debian");
  await waitFor(() =>
    expect(within(button("Лаборатория · SSH")).getByRole("img", { name: "Debian" })).toBeTruthy(),
  );
  expect(within(old).getByRole("img", { name: "Ubuntu" })).toBeTruthy();
  await user.click(screen.getByTitle("Все хосты"));
  expect(screen.getByTitle("ОС · Debian")).toBeTruthy();
});

it("при лимите одного канала открывает SFTP с повторной проверкой отпечатка и сохраняет терминал", async () => {
  const user = userEvent.setup();
  const verify = vi.fn(() => ({ current: "known", saved: "known" }));
  const login = vi.fn((args: unknown) => {
    const { filesOnly } = args as { filesOnly: boolean };
    return { id: filesOnly ? "separate-files" : "original", system: "ubuntu" };
  });
  const companion = vi.fn(() => {
    throw Error("Channel open failed");
  });
  mockIPC((cmd, args) => {
    if (cmd === "hosts") return [{ ...example, hasSecret: true }];
    if (cmd === "known_systems") return {};
    if (cmd === "verify_server") return verify();
    if (cmd === "open_ssh") return login(args);
    if (cmd === "open_companion") return companion();
    if (cmd === "local_folder") return null;
    if (cmd === "remote_folder") {
      expect(args).toMatchObject({ id: "separate-files" });
      return { path: "/data", entries: [] };
    }
    throw Error(cmd);
  });
  render(<App />);
  await user.dblClick(await screen.findByText(example.label));
  const original = await screen.findByLabelText("Терминал original");
  await user.type(original, "неотправленная команда");
  await user.click(button("SFTP"));
  await screen.findByTitle("/data");
  await user.click(button("Терминал"));
  expect((screen.getByLabelText("Терминал original") as HTMLInputElement).value).toBe(
    "неотправленная команда",
  );
  await user.click(button("SFTP"));
  expect(button("Лаборатория · SFTP").getAttribute("aria-current")).toBe("page");
  expect(companion).toHaveBeenCalledTimes(1);
  expect(verify).toHaveBeenCalledTimes(2);
  expect(login).toHaveBeenCalledTimes(2);
  expect(login).toHaveBeenLastCalledWith(
    expect.objectContaining({ useSaved: true, filesOnly: true, fingerprint: "known" }),
  );
});

it("после установки фразы сбрасывает старую в хостах и спрашивает новую до первого входа по SSH", async () => {
  const user = userEvent.setup();
  let locked = false;
  const login = vi.fn((_args: unknown) => ({ id: "unlocked", system: "ubuntu" }));
  const verify = vi.fn((_args: unknown) => ({ current: "same", saved: "same", keyProtected: locked }));
  const load = vi.fn(() => [{ ...example, keyId: sampleKey.id, hasSecret: !locked }]);
  mockIPC((cmd, args) => {
    if (cmd === "hosts") return load();
    if (cmd === "known_systems") return {};
    if (cmd === "vault_keys") return [{ ...sampleKey, encrypted: locked }];
    if (cmd === "change_key_passphrase") {
      locked = true;
      return;
    }
    if (cmd === "verify_server") return verify(args);
    if (cmd === "open_ssh") return login(args);
    throw Error(cmd);
  });
  render(<App />);
  await screen.findByText("Лаборатория");
  await user.click(button("Ключи"));
  await user.click(await screen.findByRole("button", { name: "Svatix" }));
  await user.click(button("Задать фразу"));
  await user.type(screen.getByLabelText("Кодовая фраза"), "test only");
  await user.type(screen.getByLabelText("Повторите кодовую фразу"), "test only");
  await user.click(button("Сохранить"));
  await screen.findByRole("button", { name: "Сменить фразу" });
  expect(load).toHaveBeenCalledTimes(2);
  await user.click(screen.getByTitle("Все хосты"));
  await user.dblClick(await screen.findByText("Лаборатория"));
  const phrase = await screen.findByLabelText("Кодовая фраза ключа");
  expect(login).not.toHaveBeenCalled();
  expect(verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ keyId: sampleKey.id }));
  expect((screen.getByLabelText("Сохранить кодовую фразу в профиле") as HTMLInputElement).checked).toBe(
    false,
  );
  await user.type(phrase, "test only");
  await user.click(button("Подключиться"));
  await screen.findByLabelText("Терминал unlocked");
  expect(login).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      useSaved: false,
      rememberSecret: false,
      secret: "test only",
      profile: expect.objectContaining({ hasSecret: false, keyId: sampleKey.id }),
    }),
  );
});

it("блокирует браузерную перезагрузку даже в поле модального окна и при русской раскладке", async () => {
  mockIPC((cmd) => (cmd === "hosts" ? [] : undefined));
  const user = userEvent.setup();
  render(<App />);
  await screen.findByText("Начать работу");
  expect(fireEvent.keyDown(document.body, { key: "F5" })).toBe(false);
  await user.click(button("Новый хост"));
  const field = screen.getByLabelText("Адрес");
  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { ctrlKey: true, shiftKey: true }]) {
    expect(fireEvent.keyDown(field, { code: "KeyR", key: "к", ...modifiers })).toBe(false);
  }
  expect(fireEvent.keyDown(field, { code: "KeyR", key: "r" })).toBe(true);
});
