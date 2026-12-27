// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import Files from "./Files";
import { pathParts } from "./FolderAddress";

const local = "Этот компьютер";
const remote = "api-prod-01";
const downloads = "C:\\Users\\Alex\\Downloads";
const initial = "/home/deploy";
const paths = (name: string) => screen.getByLabelText("Путь · " + name) as HTMLInputElement;
const pane = (name: string) => screen.getByRole("region", { name });
const crumbs = (name: string) => pane(name).querySelector(".file-crumbs") as HTMLElement;
const enter = (name: string) => screen.getByRole("button", { name: "Ввести путь · " + name });
const copy = (name: string) => screen.getByRole("button", { name: "Скопировать путь · " + name });
const command = (name: string) => screen.getByRole("button", { name });

async function setup() {
  const user = userEvent.setup();
  const transfer = vi.fn();
  const transferState = vi.fn();
  const loads = vi.fn();
  let current = downloads;
  mockIPC((cmd, args) => {
    const { path } = args as { path?: string };
    if (cmd === "exchange_files") {
      transfer(args);
      return { sent: 1, count: 1, errors: [], moved: false, stopped: false };
    }
    loads(cmd, args);
    if (path === "/missing") throw Error("Нет такого каталога");
    if (cmd === "local_folder") {
      if (path) current = path;
      return {
        path: current,
        entries: [
          { name: "notes.txt", directory: false, size: 7 },
          { name: "file.md", directory: false, size: 10 },
        ],
      };
    }
    if (cmd === "remote_folder") {
      const resolved = path === "." ? initial : path?.startsWith("./") ? initial + path.slice(1) : path;
      return {
        path: resolved,
        entries: [
          { name: "bin", directory: true, size: 0 },
          { name: "project.zip", directory: false, size: 16 },
        ],
      };
    }
    throw Error("Unexpected IPC command");
  });
  const reconnect = vi.fn();
  function Harness({ disconnected = false }: { disconnected?: boolean }) {
    const [remoteLeft, swap] = useState(false);
    return (
      <Files
        id="demo"
        disconnected={disconnected}
        title={remote}
        remoteLeft={remoteLeft}
        swap={() => swap((left) => !left)}
        showHidden={false}
        transferState={transferState}
        reconnect={reconnect}
      />
    );
  }
  const { rerender } = render(<Harness />);
  await waitFor(() => expect(pane(remote).dataset.available).toBe("true"));
  return {
    user,
    transfer,
    transferState,
    loads,
    reconnect,
    disconnect: () => rerender(<Harness disconnected />),
  };
}
afterEach(() => {
  cleanup();
  clearMocks();
});

it("после разрыва связи сохраняет список файлов и блокирует только отключённую сторону", async () => {
  const { user, disconnect, transfer, reconnect } = await setup();
  await user.click(screen.getByText("project.zip"));
  expect(command("Скачать")).toBeTruthy();
  const primary = pane(remote);
  disconnect();
  expect(primary.hasAttribute("inert")).toBe(true);
  expect(primary.dataset.available).toBe("false");
  expect(primary.textContent).toContain("project.zip");
  expect(pane(local).hasAttribute("inert")).toBe(false);
  expect(screen.queryByRole("button", { name: "Скачать" })).toBeNull();
  await user.click(screen.getByText("notes.txt"));
  expect((command("Отправить") as HTMLButtonElement).disabled).toBe(true);
  expect(transfer).not.toHaveBeenCalled();
  await user.click(command("Подключиться заново"));
  expect(reconnect).toHaveBeenCalledOnce();
});

it("оставляет диск и UNC-ресурс целыми, а разделители удалённых папок трактует как POSIX", () => {
  expect(pathParts("C:\\", true).items).toEqual([{ name: "C:\\", path: "C:\\" }]);
  expect(pathParts(downloads, true).items.map((p) => p.path)).toEqual([
    "C:\\",
    "C:\\Users",
    "C:\\Users\\Alex",
    downloads,
  ]);
  const share = "\\\\nas\\files\\";
  expect(pathParts(share + "Новые", true).items).toEqual([
    { name: share, path: share },
    { name: "Новые", path: share + "Новые" },
  ]);
  expect(pathParts("/home/a\\b", false).items.map((p) => p.path)).toEqual(["/", "/home", "/home/a\\b"]);
  expect(pathParts("/Users/me", true).items.map((p) => p.path)).toEqual(["/", "/Users", "/Users/me"]);
});

it("показывает локальную папку слева, сервер справа и копирует полные пути обеих папок", async () => {
  const { user, loads } = await setup();
  expect(screen.getAllByRole("region").map((n) => n.getAttribute("aria-label"))).toEqual([
    local,
    remote,
  ]);
  expect(screen.queryByText(/домашняя папка/i)).toBeNull();
  expect(crumbs(remote).title).toBe(initial);
  expect(crumbs(local).title).toBe(downloads);
  for (const [name, path] of [
    [local, downloads],
    [remote, initial],
  ] as const) {
    await user.click(copy(name));
    expect(await navigator.clipboard.readText()).toBe(path);
    expect(copy(name).title).toBe("Путь скопирован");
  }
  expect(loads).toHaveBeenCalledTimes(2);
});

it("редактирует строку после нажатия на свободное место, принимает скопированный из Windows адрес и отменяет ввод по Esc", async () => {
  const { user, loads } = await setup();
  await user.click(crumbs(local));
  expect(paths(local).value).toBe(downloads);
  expect(paths(local).selectionStart).toBe(0);
  expect(paths(local).selectionEnd).toBe(downloads.length);
  const target = "D:\\Рабочие файлы\\Тест";
  await user.paste('"' + target + '"');
  await user.keyboard("{Enter}");
  await waitFor(() => expect(crumbs(local).title).toBe(target));
  expect(loads).toHaveBeenLastCalledWith("local_folder", {
    id: "demo",
    choose: false,
    child: null,
    path: target,
  });
  await user.click(copy(local));
  expect(await navigator.clipboard.readText()).toBe(target);
  await user.keyboard("{Control>}l{/Control}");
  expect(paths(local).value).toBe(target);
  await user.paste("C:\\unused");
  await user.keyboard("{Escape}");
  expect(crumbs(local).title).toBe(target);
  expect(loads).toHaveBeenCalledTimes(3);
});

it("обрабатывает абсолютные и относительные пути SFTP, начальный каталог и корень", async () => {
  const { user, loads } = await setup();
  for (const [input, sent, opened] of [
    ["/var/log", "/var/log", "/var/log"],
    ["archives 2026", "/var/log/archives 2026", "/var/log/archives 2026"],
    ["~/bin", "./bin", initial + "/bin"],
    ["/", "/", "/"],
    ["srv", "/srv", "/srv"],
  ] as const) {
    await user.click(enter(remote));
    await user.paste(input);
    await user.click(screen.getByTitle("Открыть указанный путь"));
    await waitFor(() => expect(crumbs(remote).title).toBe(opened));
    expect(loads).toHaveBeenLastCalledWith("remote_folder", { id: "demo", path: sent });
    if (opened === "/")
      expect((within(pane(remote)).getByTitle("На уровень выше") as HTMLButtonElement).disabled).toBe(
        true,
      );
  }
  await user.click(command("Действия · " + remote));
  await user.click(command("В начальную папку"));
  expect(crumbs(remote).title).toBe(initial);
  await user.click(within(pane(remote)).getByText("home"));
  expect(crumbs(remote).title).toBe("/home");
});

it("при ошибке оставляет файлы и черновик, копирует открытый каталог и позволяет исправить путь", async () => {
  const { user } = await setup();
  await user.click(crumbs(remote));
  await user.paste("/missing");
  await user.keyboard("{Enter}");
  expect((await screen.findByRole("alert")).textContent).toContain("Нет такого каталога");
  expect(paths(remote).value).toBe("/missing");
  expect(screen.getByText("project.zip")).toBeTruthy();
  await user.click(copy(remote));
  expect(await navigator.clipboard.readText()).toBe(initial);
  await user.clear(paths(remote));
  await user.paste("/srv/Папка 1");
  await user.keyboard("{Enter}");
  await waitFor(() => expect(crumbs(remote).title).toBe("/srv/Папка 1"));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("после смены сторон сохраняет фильтр, каталог и выбранный файл, правильно отправляет и скачивает", async () => {
  const { user, loads, transfer, transferState } = await setup();
  await user.click(enter(remote));
  await user.paste("/srv");
  await user.keyboard("{Enter}");
  await user.click(command("Фильтр · " + local));
  const filter = screen.getByRole("searchbox");
  await user.type(filter, "notes");
  await user.click(screen.getByText("notes.txt"));
  expect(command("Отправить").querySelector(".lucide-arrow-right")).toBeTruthy();
  await user.click(command("Поменять панели местами"));
  expect(screen.getAllByRole("region").map((n) => n.getAttribute("aria-label"))).toEqual([
    remote,
    local,
  ]);
  expect(crumbs(remote).title).toBe("/srv");
  expect(screen.getByRole("searchbox")).toBe(filter);
  expect(screen.queryByText("file.md")).toBeNull();
  expect(loads).toHaveBeenCalledTimes(3);
  expect(command("Отправить").querySelector(".lucide-arrow-left")).toBeTruthy();
  await user.click(command("Отправить"));
  expect(transfer).toHaveBeenCalledWith({
    request: {
      owner: "demo",
      token: expect.any(String),
      style: "parentheses",
      child: null,
      location: { id: "demo", dir: "/srv", local: false },
      source: {
        kind: "panels",
        location: { id: "demo", dir: downloads, local: true },
        items: [expect.objectContaining({ name: "notes.txt" })],
      },
    },
    progress: expect.anything(),
  });
  await user.click(screen.getByText("project.zip"));
  expect(command("Скачать").querySelector(".lucide-arrow-right")).toBeTruthy();
  await user.click(command("Скачать"));
  expect(transfer).toHaveBeenLastCalledWith({
    request: {
      owner: "demo",
      token: expect.any(String),
      style: "parentheses",
      child: null,
      location: { id: "demo", dir: downloads, local: true },
      source: {
        kind: "panels",
        location: { id: "demo", dir: "/srv", local: false },
        items: [expect.objectContaining({ name: "project.zip" })],
      },
    },
    progress: expect.anything(),
  });
  expect(transferState.mock.calls).toEqual([
    ["demo", true],
    ["demo", false],
    ["demo", true],
    ["demo", false],
  ]);
});

function sideButton(side: string, button: number) {
  const target = pane(side).querySelector(".file-list")!;
  expect(fireEvent.mouseDown(target, { button, cancelable: true })).toBe(false);
  expect(fireEvent.mouseUp(target, { button, cancelable: true })).toBe(false);
}
it("возвращается Mouse 4/5 по истории своей стороны, сохраняет историю после обмена панелей", async () => {
  const { user, loads } = await setup();
  const status = document.querySelector(".file-status")!;
  expect(status.textContent).toBe("");
  expect(document.querySelector(".file-total")).toBeNull();
  await user.click(within(pane(remote)).getByText("bin"));
  await waitFor(() => expect(crumbs(remote).title).toBe(initial + "/bin"));
  await user.click(enter(local));
  await user.paste("D:\\Projects");
  await user.keyboard("{Enter}");
  await waitFor(() => expect(crumbs(local).title).toBe("D:\\Projects"));
  await user.click(command("Поменять панели местами"));
  const before = loads.mock.calls.length;
  sideButton(remote, 3);
  await waitFor(() => expect(crumbs(remote).title).toBe(initial));
  expect(crumbs(local).title).toBe("D:\\Projects");
  sideButton(remote, 3);
  expect(loads.mock.calls.length).toBe(before + 1);
  sideButton(local, 3);
  await waitFor(() => expect(crumbs(local).title).toBe(downloads));
  sideButton(remote, 4);
  await waitFor(() => expect(crumbs(remote).title).toBe(initial + "/bin"));
  sideButton(local, 4);
  await waitFor(() => expect(crumbs(local).title).toBe("D:\\Projects"));
  expect(document.querySelector(".file-status")).toBe(status);
  expect(status.textContent).toBe("");
});

it("при неудачном вводе и F5 сохраняет переход вперёд, при открытии другой папки начинает новую ветку", async () => {
  const { user, loads } = await setup();
  await user.click(enter(remote));
  await user.paste("/etc");
  await user.keyboard("{Enter}");
  await waitFor(() => expect(crumbs(remote).title).toBe("/etc"));
  const press = (key: string, altKey = false) =>
    fireEvent.keyDown(pane(remote).querySelector(".file-list")!, { key, altKey });
  press("ArrowLeft", true);
  await waitFor(() => expect(crumbs(remote).title).toBe(initial));
  press("F5");
  await waitFor(() => expect(pane(remote).dataset.available).toBe("true"));
  await user.click(enter(remote));
  await user.paste("/missing");
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("alert")).toBeTruthy();
  await user.keyboard("{Backspace}");
  expect(paths(remote).value).toBe("/missin");
  await user.keyboard("{Escape}");
  press("ArrowRight", true);
  await waitFor(() => expect(crumbs(remote).title).toBe("/etc"));
  sideButton(remote, 3);
  await waitFor(() => expect(crumbs(remote).title).toBe(initial));
  await user.click(within(pane(remote)).getByText("home"));
  await waitFor(() => expect(crumbs(remote).title).toBe("/home"));
  const before = loads.mock.calls.length;
  sideButton(remote, 4);
  expect(loads.mock.calls.length).toBe(before);
  expect(crumbs(remote).title).toBe("/home");
});

it("не передаёт Mouse 4 отключённому серверу и не трогает историю по средней кнопке", async () => {
  const { user, loads, disconnect } = await setup();
  await user.click(within(pane(remote)).getByText("bin"));
  await waitFor(() => expect(crumbs(remote).title).toBe(initial + "/bin"));
  const before = loads.mock.calls.length;
  fireEvent.mouseDown(pane(remote), { button: 1 });
  disconnect();
  fireEvent.mouseDown(pane(remote), { button: 3 });
  expect(loads.mock.calls.length).toBe(before);
});
