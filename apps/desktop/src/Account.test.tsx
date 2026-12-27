// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { Account, AccountBadge, useCloud } from "./Account";

const server = "https://api.termium.tech";
const email = "demo@example.test";
const initial = {
  email: null,
  server,
  offline: false,
  enabled: false,
  paused: false,
  available: null,
  site: "https://termium.tech",
};
const reload = vi.fn(() => Promise.resolve());
function Harness() {
  const cloud = useCloud(reload, false);
  return (
    <>
      <AccountBadge cloud={cloud} open={() => {}} />
      <Account cloud={cloud} />
    </>
  );
}
const button = (name: string) => screen.getByRole("button", { name });
beforeEach(() => {
  vi.stubGlobal("isTauri", true);
  reload.mockClear();
});
afterEach(() => {
  cleanup();
  clearMocks();
  vi.unstubAllGlobals();
});
it("не включает облако при входе и отправляет пароль хранилища только нативной команде включения", async () => {
  const user = userEvent.setup();
  const requests: string[] = [];
  mockIPC((cmd, args) => {
    expect(cmd).toBe("cloud_action");
    const { request } = args as { request: Record<string, string> };
    requests.push(request.action!);
    if (request.action === "status") return initial;
    const online = { ...initial, server, available: true };
    if (request.action === "check") return online;
    if (request.action === "login") {
      expect(request).toEqual({ action: "login", register: true, language: "ru" });
      return { ...online, email };
    }
    if (request.action === "enable") {
      expect(request.passphrase).toEqual("vault-password");
      return { ...online, email, enabled: true, downloaded: true, lastSync: 1700000000 };
    }
    if (request.action === "offline") return { ...initial, server, email, enabled: true, offline: true };
    throw Error("Unexpected request");
  });
  render(<Harness />);
  await screen.findByText("https://termium.tech");
  expect(screen.queryByLabelText("Пароль аккаунта")).toBeNull();
  await user.click(await screen.findByRole("button", { name: "Создать аккаунт" }));
  await screen.findByText("Вход выполнен");
  expect(requests).toEqual(["status", "check", "login"]);
  await user.type(screen.getByLabelText("Пароль шифрования"), "vault-password");
  const repeat = screen.getByLabelText("Повторите пароль шифрования");
  await user.type(repeat, "other-password");
  await user.click(button("Включить и синхронизировать"));
  expect(screen.getByRole("alert").textContent).toContain("не совпадают");
  expect(requests).not.toContain("enable");
  await user.clear(repeat);
  await user.type(repeat, "vault-password");
  await user.click(button("Включить и синхронизировать"));
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  await user.click(screen.getByRole("switch", { name: "Автономный режим" }));
  expect(requests).toEqual(["status", "check", "login", "enable", "offline"]);
  expect((button("Синхронизировать") as HTMLButtonElement).disabled).toBe(true);
});

it("показывает только termium Cloud и проверяет доступность перед входом", async () => {
  const user = userEvent.setup();
  const requests: unknown[] = [];
  mockIPC((_cmd, args) => {
    const { request } = args as { request: Record<string, string> };
    requests.push(request);
    if (request.action === "login") return { ...initial, email, available: true };
    return { ...initial, available: true };
  });
  render(<Harness />);
  await screen.findByText("https://termium.tech");
  expect(screen.getByText("termium Cloud")).toBeTruthy();
  expect(screen.getByText(server)).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  await user.click(button("Проверить"));
  await user.click(await screen.findByRole("button", { name: "Войти на сайте" }));
  await screen.findByText("Вход выполнен");
  expect(requests).toEqual([
    { action: "status" },
    { action: "check" },
    { action: "check" },
    { action: "login", register: false, language: "ru" },
  ]);
});

it("отменяет ожидание браузера, не запрашивая пароль", async () => {
  const user = userEvent.setup();
  let finish: () => void = () => {};
  const online = { ...initial, server, available: true };
  mockIPC((cmd, args) => {
    if (cmd === "cancel_browser_login") {
      finish();
      return;
    }
    const { request } = args as { request: { action: string } };
    if (request.action === "login")
      return new Promise((resolve) => {
        finish = () => resolve({ ...online, error: "Вход отменён." });
      });
    return online;
  });
  render(<Harness />);
  await user.click(await screen.findByRole("button", { name: "Войти на сайте" }));
  await screen.findByText("Завершите вход в браузере");
  expect(screen.queryByLabelText("Пароль аккаунта")).toBeNull();
  await user.click(button("Отмена"));
  await screen.findByText("Вход отменён.");
});

it("блокирует вход с посторонним адресом авторизации и в офлайн-режиме", async () => {
  const user = userEvent.setup();
  mockIPC((_cmd, args) => {
    const { request } = args as { request: { action: string } };
    return {
      ...initial,
      server,
      available: true,
      offline: request.action === "offline",
      site: request.action === "check" ? "https://other.example.test" : initial.site,
    };
  });
  render(<Harness />);
  await screen.findByText("Доступен");
  expect(screen.queryByRole("button", { name: "Войти на сайте" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Создать аккаунт" })).toBeNull();
  await user.click(screen.getByRole("switch", { name: "Автономный режим" }));
  expect(screen.queryByRole("button", { name: "Войти на сайте" })).toBeNull();
});

it("просит отдельное подтверждение замены при конфликте и не запускает синхронизацию автоматически", async () => {
  const user = userEvent.setup();
  const requests: string[] = [];
  mockIPC((_cmd, args) => {
    const { request } = args as { request: { action: string; local?: boolean } };
    requests.push(request.action);
    const online = { ...initial, email, server, available: true, enabled: true };
    if (request.action === "resolve") {
      expect(request.local).toBe(false);
      return { ...online, downloaded: true, lastSync: 1700000000 };
    }
    return { ...online, conflict: { localCount: 2, remoteCount: 3 } };
  });
  render(<Harness />);
  await user.click(await screen.findByRole("button", { name: "Оставить серверную" }));
  expect(requests).toEqual(["status", "check"]);
  await user.click(button("Заменить данные на компьютере"));
  expect(reload).toHaveBeenCalled();
  expect(requests.at(-1)).toBe("resolve");
});
