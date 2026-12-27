// @vitest-environment jsdom
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { cleanup, render, screen, within, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { clearMocks, mockWindows, mockIPC } from "@tauri-apps/api/mocks";
import { emptyHost, type Host } from "./model";
import { App } from "./App";

const prod: Host = {
  ...emptyHost,
  id: "primary",
  label: "Prod API",
  username: "tester",
  host: "api.invalid",
  favorite: true,
  tags: "prod, api",
  group: "Team",
  port: 2022,
  hasSecret: true,
  revision: [2, 8, 13],
};
const stage: Host = {
  ...emptyHost,
  id: "secondary",
  label: "Staging",
  username: "admin",
  host: "staging.invalid",
  tags: "dev",
  keyPath: "/test/private",
  embeddedKey: true,
  hasSecret: true,
  revision: [12, 5, 9],
};
const byButton = (name: string) => screen.getByRole("button", { name });
const input = () => screen.getByRole("combobox", { name: "Поиск хостов" }) as HTMLInputElement;

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal("isTauri", true);
  HTMLElement.prototype.scrollIntoView = vi.fn();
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
});

async function start(profiles = [stage, prod]) {
  const user = userEvent.setup();
  const verify = vi.fn(),
    auth = vi.fn(),
    edit = vi.fn(),
    closed = vi.fn(),
    remote = vi.fn();
  mockIPC((cmd, args) => {
    switch (cmd) {
      case "cloud_action":
        return { server: "", offline: false, enabled: false };
      case "hosts":
        return profiles;
      case "verify_server":
        verify(args);
        return { current: "SHA256:fixture", saved: null };
      case "open_ssh":
        auth(args);
        return { id: "fake-session", system: "debian" };
      case "save_host":
        edit(args);
        return { ...(args as { profile: Host }).profile, revision: [1, 2, 3] };
      case "set_favorite": {
        edit(args);
        const { id, favorite } = args as { id: string; favorite: boolean };
        return { ...profiles.find((h) => h.id === id), favorite, revision: [1, 2, 3] };
      }
      case "local_folder":
        return { path: "Downloads", entries: [] };
      case "remote_folder":
        remote(args);
        return {
          path: "/home/tester",
          entries: [{ name: "example.file", directory: false, size: 7, modified: null }],
        };
      case "close_session":
        closed(args);
        return;
      default:
        if (!cmd.startsWith("plugin:webview|")) throw Error(cmd);
    }
  });
  render(<App />);
  await screen.findByRole("listbox");
  return { user, verify, auth, edit, closed, remote };
}

it("стрелки и один клик выбирают хост, Enter начинает проверку отпечатка", async () => {
  const { user, verify, auth } = await start();
  expect(document.activeElement).toBe(input());
  await user.keyboard("{ArrowDown}");
  expect(screen.getByRole("option", { selected: true }).textContent).toContain(stage.label);
  await user.click(screen.getByText(prod.label));
  expect(screen.getByRole("option", { selected: true }).textContent).toContain(prod.label);
  expect(verify).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  await screen.findByText("Первое подключение");
  expect(verify).toHaveBeenCalledWith(expect.objectContaining({ host: prod.host, port: prod.port }));
  expect(auth).not.toHaveBeenCalled();
});
it("Ctrl+E изменяет профиль из поиска без чтения сохранённого пароля", async () => {
  const { user, verify, edit } = await start();
  await user.type(input(), "@tester #prod :2022");
  expect(screen.getAllByRole("option")).toHaveLength(1);
  await user.keyboard("{Control>}e{/Control}");
  const dialog = within(screen.getByRole("dialog", { name: "Изменить хост" }));
  expect((dialog.getByLabelText("Пароль SSH") as HTMLInputElement).value).toBe("");
  await user.clear(dialog.getByLabelText("Название"));
  await user.type(dialog.getByLabelText("Название"), "API Blue");
  await user.click(dialog.getByRole("button", { name: "Сохранить" }));
  expect(edit).toHaveBeenCalledWith(
    expect.objectContaining({
      expected: prod.revision,
      secret: null,
      forget: false,
      profile: expect.objectContaining({ label: "API Blue" }),
    }),
  );
  expect(edit.mock.calls[0]![0].profile.revision).toBeUndefined();
  expect(verify).not.toHaveBeenCalled();
  expect(screen.getByRole("option").textContent).toContain("API Blue");
});
it("контекстное меню меняет избранное с сохранением привязки ключа", async () => {
  const { user, verify, edit } = await start();
  await user.pointer({ target: screen.getByText(stage.label), keys: "[MouseRight]" });
  await user.click(screen.getByRole("menuitem", { name: "В избранное" }));
  expect(edit).toHaveBeenCalledWith({ id: stage.id, expected: stage.revision, favorite: true });
  expect(verify).not.toHaveBeenCalled();
  await user.click(byButton("Избранное"));
  expect(screen.getAllByRole("option")).toHaveLength(2);
});
it("Ctrl+Enter открывает меню, копия создаётся без ключа, пароля и токена версии", async () => {
  const { user, verify, edit } = await start();
  await user.keyboard("{ArrowDown}{Control>}{Enter}{/Control}");
  expect(screen.getByRole("menu")).toBeTruthy();
  await user.keyboard("{ArrowDown}");
  expect(document.activeElement?.textContent).toContain("Открыть SFTP");
  await user.click(screen.getByRole("menuitem", { name: /Дублировать/ }));
  const d = within(screen.getByRole("dialog", { name: "Новый хост" }));
  expect((d.getByLabelText("Адрес") as HTMLInputElement).value).toBe(stage.host);
  expect((d.getByLabelText("Пароль SSH") as HTMLInputElement).value).toBe("");
  expect(d.queryByLabelText("Забыть пароль")).toBeNull();
  await user.click(d.getByRole("button", { name: "Сохранить" }));
  const args = edit.mock.calls[0]![0];
  expect(args.profile).toMatchObject({ id: "", username: stage.username, keyPath: null });
  expect(args.profile.hasSecret).toBeUndefined();
  expect(args.expected).toBeUndefined();
  expect(args.embedKey).toBe(false);
  expect(verify).not.toHaveBeenCalled();
});
it("Shift+Enter открывает SFTP, Ctrl+K и Esc оставляют сеанс и каталог на месте", async () => {
  const { user, auth, closed, remote } = await start();
  await user.keyboard("{Shift>}{Enter}{/Shift}");
  await user.click(await screen.findByRole("button", { name: "Сохранить и продолжить" }));
  await screen.findByText("example.file");
  expect(auth).toHaveBeenCalledWith(expect.objectContaining({ useSaved: true, secret: "" }));
  await user.keyboard("{Control>}k{/Control}");
  const modal = within(await screen.findByRole("dialog", { name: "Быстрый поиск" }));
  expect(document.activeElement).toBe(modal.getByRole("combobox"));
  await user.keyboard("staging{Escape}");
  expect((modal.getByRole("combobox") as HTMLInputElement).value).toBe("");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("example.file")).toBeTruthy();
  expect(remote).toHaveBeenCalledTimes(1);
  expect(closed).not.toHaveBeenCalled();
});
it("обрабатывает разовый адрес SFTP с отдельным паролем только после сверки отпечатка", async () => {
  const { user, verify, auth, edit } = await start();
  await user.type(input(), "sftp -P 2201 test@unique.invalid{Enter}");
  const dialog = within(screen.getByRole("dialog", { name: "Быстрое подключение" }));
  expect((dialog.getByLabelText("Порт") as HTMLInputElement).value).toBe("2201");
  await user.type(dialog.getByLabelText("Пароль SSH"), "local-fixture");
  await user.click(dialog.getByRole("button", { name: "Продолжить" }));
  expect(verify).toHaveBeenCalledWith(expect.objectContaining({ host: "unique.invalid", port: 2201 }));
  expect(auth).not.toHaveBeenCalled();
  await user.click(await screen.findByRole("button", { name: "Сохранить и продолжить" }));
  await screen.findByText("example.file");
  expect(auth).toHaveBeenCalledWith(
    expect.objectContaining({ secret: "local-fixture", rememberSecret: false }),
  );
  expect(edit).not.toHaveBeenCalled();
});
it("команды открывают настройки, Escape закрывает меню и возвращает фокус", async () => {
  const { user, verify } = await start();
  await user.click(byButton("Действия"));
  await user.keyboard("{Escape}");
  expect(document.activeElement).toBe(input());
  await user.keyboard("> настройки{Enter}");
  expect(await screen.findByRole("dialog", { name: "Настройки" })).toBeTruthy();
  expect(verify).not.toHaveBeenCalled();
});
it("дополняет запрос фильтрами и закрывает справку повторным нажатием", async () => {
  const { user, verify } = await start();
  await user.keyboard("prod");
  const filter = byButton("Фильтры и команды");
  await user.click(filter);
  await user.click(filter);
  expect(screen.queryByRole("menu")).toBeNull();
  await user.click(filter);
  await user.click(screen.getByRole("menuitem", { name: /По пользователю/ }));
  expect(input().value).toBe("prod @");
  expect(document.activeElement).toBe(input());
  await user.keyboard("tester");
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(screen.getByRole("option").textContent).toContain(prod.label);
  await user.keyboard("{Escape}ssh://{Enter}");
  expect(screen.queryByRole("option")).toBeNull();
  expect(verify).not.toHaveBeenCalled();
});
it("повторный Ctrl+K выделяет запрос, Ctrl+N из поиска открывает редактор", async () => {
  const { user, verify } = await start();
  await user.click(byButton("Все хосты"));
  await user.keyboard("{Control>}k{/Control}test{Control>}k{/Control}");
  expect(input().selectionStart).toBe(0);
  expect(input().selectionEnd).toBe(4);
  await user.keyboard("{Control>}n{/Control}");
  expect(screen.getByRole("dialog", { name: "Новый хост" })).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "Быстрый поиск" })).toBeNull();
  expect(verify).not.toHaveBeenCalled();
});
it("после редактирования поверх списка сохраняет запрос, выбор и режим SFTP", async () => {
  const { user, verify } = await start();
  await user.click(byButton("Все хосты"));
  await user.keyboard("{Control>}k{/Control}invalid");
  const modal = within(screen.getByRole("dialog", { name: "Быстрый поиск" }));
  await user.click(modal.getByRole("button", { name: "SFTP" }));
  await user.click(modal.getByRole("button", { name: "Изменить хост Staging" }));
  const editor = within(screen.getByRole("dialog", { name: "Изменить хост" }));
  await user.type(editor.getByLabelText("Название"), " 02");
  await user.click(editor.getByRole("button", { name: "Сохранить" }));
  expect(document.activeElement).toBe(modal.getByRole("combobox"));
  expect(input().value).toBe("invalid");
  expect(modal.getByRole("option", { selected: true }).textContent).toContain("Staging 02");
  expect(modal.getByRole("button", { name: "SFTP" }).getAttribute("aria-pressed")).toBe("true");
  expect(verify).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  await screen.findByText("Первое подключение");
  expect(verify).toHaveBeenCalledWith(expect.objectContaining({ host: stage.host }));
});
it("сеанс, который открылся раньше, не обгоняет предыдущее подключение в панели", async () => {
  const { user, auth } = await start();
  await user.keyboard("{Enter}");
  await screen.findByText("Первое подключение");
  await user.keyboard("{Control>}k{/Control}staging{Shift>}{Enter}{/Shift}");
  await user.click(await screen.findByRole("button", { name: "Сохранить и продолжить" }));
  await screen.findByText("example.file");
  expect(auth).toHaveBeenCalledTimes(1);
  const nav = within(screen.getByRole("navigation", { name: "Сеансы" }));
  const elements = nav.getAllByRole("button", { name: /^(Prod API|Staging) · (SSH|SFTP)$/ });
  expect(elements.map((element) => element.querySelector(".tab-label")?.textContent)).toEqual([
    prod.label,
    stage.label,
  ]);
  await user.click(elements[0]!);
  expect(screen.getByText("Первое подключение")).toBeTruthy();
});
it("показывает в поиске ограниченное число строк и выбирает хост за границей первой страницы", async () => {
  const profiles = Array.from({ length: 250 }, (_, i) => ({
    ...stage,
    id: String(i),
    label: "S-" + i,
    host: i + ".invalid",
  }));
  const { verify } = await start(profiles);
  expect(screen.getAllByRole("option").length).toBeLessThan(250);
  fireEvent.keyDown(input(), { key: "End", ctrlKey: true });
  expect(screen.getByRole("option", { selected: true }).textContent).toContain("S-249");
  expect(screen.getAllByRole("option").length).toBeLessThan(32);
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() =>
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ host: "249.invalid" })),
  );
});
