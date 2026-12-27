// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within, fireEvent } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import userEvent from "@testing-library/user-event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import Files from "./Files";
import { emptyHost } from "./model";
import { defaults } from "./preferences";
import { targetPath, fileCount } from "./fileSelection";
import { playSuccess } from "./fileSound";

vi.mock("./fileSound", () => ({ prepareSound: vi.fn(), playSuccess: vi.fn() }));

const primary = {
  ...emptyHost,
  id: "primary",
  label: "Atlas",
  host: "atlas.invalid",
  username: "deploy",
  hasSecret: true,
};
const other = { ...primary, id: "other", label: "Vega", host: "vega.invalid", group: "Запасные" };
const local = "Этот компьютер";
const pane = (name: string) => within(screen.getByRole("region", { name }));
const button = (name: string) => screen.getByRole("button", { name });
const choose = (title = local) => button("Выбрать источник · " + title);
const rows = (items: string[]) =>
  items.map((name, i) => ({
    name: name.replace(/\/$/, ""),
    directory: name.endsWith("/"),
    size: i * 10,
    modified: null,
  }));

type ExchangeArgs = {
  request: {
    source: { kind: string; items?: { name: string }[] };
    token: string;
    style: string;
    child: string | null;
  };
  progress: { onmessage: (value: unknown) => void };
};
const success = { sent: 1, count: 1, skipped: 0, errors: [] as string[], moved: false, stopped: false };
async function setup(prefs = defaults) {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  const calls = {
    action: vi.fn(async (_args: Record<string, unknown>) => {}),
    clipboard: vi.fn(),
    external: vi.fn(async ({ request }: ExchangeArgs) => {
      const count = request.source.items?.length ?? 2;
      return { ...success, sent: count, count, moved: request.source.kind === "move" };
    }),
    drag: vi.fn(async (_args: Record<string, unknown>) => true),
    resolve: vi.fn(),
    cancel: vi.fn(),
    logout: vi.fn(),
    verify: vi.fn((_args: Record<string, unknown>) => ({
      current: "same",
      saved: "same" as string | null,
    })),
    login: vi.fn((_args: Record<string, unknown>) => ({ id: "session-b", system: "ubuntu" })),
    folder: vi.fn(({ path, id }: Record<string, unknown>) => ({
      path: path === "." ? (id === "session-a" ? "/src" : "/dest") : path,
      entries:
        id === "session-a"
          ? rows(["conf/", "a", "b", "c", "d", ".secret"])
          : rows(["out/", "config.toml", "two"]),
    })),
    open: vi.fn((_args: Record<string, unknown>) => ({
      editId: "draft",
      localPath: "C:\\test\\copy",
      opened: true,
    })),
    check: vi.fn(() => [{ editId: "draft", revision: null as string | null, error: null }]),
    save: vi.fn(async (_args: Record<string, unknown>) => {}),
    finish: vi.fn(() => false),
    lock: vi.fn(),
    tracking: vi.fn(),
    connected: vi.fn(),
  };
  mockIPC(
    (cmd, arg) => {
      const args = arg as Record<string, unknown>;
      switch (cmd) {
        case "file_action":
          return calls.action(args);
        case "clipboard_files":
          return calls.clipboard(args);
        case "can_paste":
          return true;
        case "exchange_files":
          return calls.external(arg as unknown as ExchangeArgs);
        case "resolve_conflict":
          return calls.resolve(args);
        case "drag_files":
          return calls.drag(args);
        case "local_folder":
          return { path: "C:\\Work", entries: rows(["drop/", "memo.txt", "memo.zip", "other"]) };
        case "remote_folder":
          return calls.folder(args);
        case "verify_server":
          return calls.verify(args);
        case "open_ssh":
          return calls.login(args);
        case "identify_system":
          return "ubuntu";
        case "cancel_transfer":
          return calls.cancel(args);
        case "open_edit":
          return calls.open(args);
        case "check_edits":
          return calls.check();
        case "finish_edit":
          return calls.finish();
        case "save_edit":
          return calls.save(args);
        case "close_session":
          return calls.logout(args);
        default:
          throw Error(cmd);
      }
    },
    { shouldMockEvents: true },
  );
  const user = userEvent.setup();
  function Demo() {
    const [left, setLeft] = useState(false);
    return (
      <Files
        id="session-a"
        host={primary}
        title="Atlas"
        showHidden={false}
        prefs={prefs}
        remoteLeft={left}
        swap={() => setLeft(!left)}
        transferState={calls.lock}
        reconnect={() => {}}
        servers={{
          hosts: [primary, other],
          recent: [],
          connected: calls.connected,
          onSystem: vi.fn(),
          tracking: calls.tracking,
          edit: vi.fn(),
        }}
      />
    );
  }
  const view = render(<Demo />);
  await waitFor(() =>
    expect(screen.getByRole("region", { name: "Atlas" }).dataset.available).toBe("true"),
  );
  const connect = async () => {
    await user.click(choose());
    await user.type(screen.getByRole("combobox"), "запасные{Enter}");
    await screen.findByText("config.toml");
  };
  return { user, calls, view, connect };
}

afterEach(() => {
  cleanup();
  clearMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "elementFromPoint");
});

it("выбирает второй сервер, передаёт в двух направлениях с обменом мест и закрывает только его", async () => {
  const { user, calls, connect } = await setup();
  await connect();
  expect(calls.verify).toHaveBeenCalledWith(expect.objectContaining({ host: other.host, port: 22 }));
  expect(calls.login).toHaveBeenCalledWith(
    expect.objectContaining({ useSaved: true, fingerprint: "same", profile: other }),
  );
  expect(calls.connected).toHaveBeenCalledWith(other, false, expect.any(String), {
    current: "same",
    saved: "same",
  });
  await user.click(pane("Atlas").getByText("a"));
  await user.click(button("Копировать"));
  expect(calls.external.mock.lastCall![0].request).toMatchObject({
    owner: "session-a",
    token: expect.any(String),
    child: null,
    location: { id: "session-b", dir: "/dest", local: false },
    source: {
      kind: "panels",
      location: { id: "session-a", dir: "/src", local: false },
      items: [{ name: "a" }],
    },
  });
  await user.click(pane("Vega").getByText("out"));
  await user.click(pane("Vega").getByText("two"));
  await user.click(button("Поменять панели местами"));
  await user.click(button("Копировать"));
  expect(calls.external.mock.lastCall![0].request).toMatchObject({
    owner: "session-a",
    token: expect.any(String),
    child: null,
    location: { id: "session-a", dir: "/src", local: false },
    source: {
      kind: "panels",
      location: { id: "session-b", dir: "/dest/out", local: false },
      items: [{ name: "two" }],
    },
  });
  expect(calls.logout).not.toHaveBeenCalled();
  await user.click(choose("Vega"));
  await user.click(screen.getByRole("option", { name: local }));
  await screen.findByText("memo.txt");
  await waitFor(() => expect(calls.logout).toHaveBeenCalledWith({ id: "session-b" }));
  expect(calls.logout).toHaveBeenCalledTimes(1);
});

it("сохраняет выделение при смене назначения и сбрасывает при смене источника", async () => {
  const { user, connect, calls } = await setup();
  await user.click(pane("Atlas").getByText("b"));
  await user.keyboard("{Shift>}");
  await user.click(pane("Atlas").getByText("d"));
  await user.keyboard("{/Shift}");
  await connect();
  await user.click(button("Копировать"));
  await screen.findByText(/Скопировано 3 файла/);
  expect(calls.external.mock.lastCall![0].request.source.items?.map((e) => e.name)).toEqual([
    "b",
    "c",
    "d",
  ]);
  await user.click(pane("Vega").getByText("two"));
  await user.click(choose("Vega"));
  await user.click(screen.getByRole("option", { name: local }));
  await screen.findByText("memo.txt");
  expect(screen.queryByRole("button", { name: "Отправить" })).toBeNull();
});

it("блокирует вход при изменении ключа второго сервера, сохраняет старую панель при отмене", async () => {
  const { user, calls } = await setup();
  calls.verify.mockReturnValue({ current: "new", saved: "old" });
  await user.click(choose());
  await user.click(screen.getByRole("option", { name: /Vega/ }));
  await screen.findByText("Ключ сервера изменился");
  expect((button("Заменить и продолжить") as HTMLButtonElement).disabled).toBe(true);
  expect(calls.login).not.toHaveBeenCalled();
  await user.click(button("Закрыть"));
  expect(pane(local).getByText("memo.txt")).toBeTruthy();
  expect(calls.logout).not.toHaveBeenCalled();
});

it("поддерживает разовый вход по адресу и не сохраняет его пароль", async () => {
  const { user, calls, view } = await setup();
  await user.click(choose());
  await user.type(screen.getByRole("combobox"), "jane@backup.invalid:2202{Enter}");
  await user.type(await screen.findByLabelText("Пароль SSH"), "fixture{Enter}");
  await screen.findByText("config.toml");
  expect(calls.login).toHaveBeenCalledWith(
    expect.objectContaining({
      profile: expect.objectContaining({ username: "jane", host: "backup.invalid", port: 2202 }),
      useSaved: false,
      rememberSecret: false,
    }),
  );
  view.unmount();
  expect(calls.logout).toHaveBeenCalledWith({ id: "session-b" });
});

it("выделяет Ctrl, Shift и Ctrl+A, не копирует скрытые файлы, снимает выделение при фильтре", async () => {
  const { user, calls } = await setup();
  const panel = pane("Atlas");
  const click = async (name: string) => user.click(panel.getByText(name));
  await click("a");
  await user.keyboard("{Control>}");
  await click("c");
  await click("a");
  await user.keyboard("{/Control}");
  expect(
    panel.getAllByRole("button", { pressed: true }).filter((el) => el.classList.contains("file-entry")),
  ).toHaveLength(1);
  await click("b");
  await user.keyboard("{Shift>}");
  await click("d");
  await user.keyboard("{/Shift}");
  expect(screen.getByText(/3 файла ·/)).toBeTruthy();
  await user.keyboard("{Control>}a{/Control}");
  expect(screen.getByText(/4 файла ·/)).toBeTruthy();
  await user.click(button("Фильтр · Atlas"));
  await user.type(screen.getByRole("searchbox"), "c");
  expect(screen.queryByRole("button", { name: "Скачать" })).toBeNull();
  await click("c");
  await user.keyboard("{Control>}a{/Control}");
  await user.click(button("Скачать"));
  expect(calls.external).toHaveBeenCalledTimes(1);
  expect(calls.external.mock.lastCall![0].request.source.items).toMatchObject([{ name: "c" }]);
});

it("обводит только другую панель и направляет туда всё выделение, без перехода в папку", async () => {
  const { user, calls, connect } = await setup();
  await connect();
  const source = pane("Atlas").getByText("a").closest("button")!;
  const target = pane("Vega").getByText("out");
  await user.click(source);
  await user.keyboard("{Shift>}");
  await user.click(pane("Atlas").getByText("c"));
  await user.keyboard("{/Shift}");
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: (x: number) => (x > 100 ? target : source),
  });
  const pointer = { pointerId: 5, isPrimary: true, button: 0, clientY: 50 };
  fireEvent.pointerDown(source, { ...pointer, clientX: 10 });
  fireEvent.pointerMove(window, { ...pointer, clientX: 50 });
  expect(screen.queryByText("Скопировать 3 файла")).toBeNull();
  fireEvent.pointerMove(window, { ...pointer, clientX: 300 });
  expect(pane("Vega").getByText("Скопировать 3 файла")).toBeTruthy();
  expect(pane("Vega").getByText("/dest/out")).toBeTruthy();
  fireEvent.pointerUp(window, { ...pointer, clientX: 300 });
  await screen.findByText(/Скопировано 3 файла/);
  expect(calls.external.mock.lastCall![0].request).toMatchObject({
    source: { kind: "panels", items: [{ name: "a" }, { name: "b" }, { name: "c" }] },
    child: "out",
  });
  expect(calls.folder).toHaveBeenCalledTimes(2);
  expect(playSuccess).toHaveBeenCalledTimes(1);
  expect(calls.lock.mock.calls.slice(-2)).toEqual([
    ["session-a", true],
    ["session-a", false],
  ]);
});

it("отменяет перетаскивание по Escape и не начинает передачу при отпускании", async () => {
  const { calls } = await setup();
  const row = pane(local).getByText("memo.zip").closest("button")!;
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => pane("Atlas").getByText("b"),
  });
  const pointer = { pointerId: 4, isPrimary: true, button: 0, clientY: 50 };
  fireEvent.pointerDown(row, { ...pointer, clientX: 10 });
  fireEvent.pointerMove(window, { ...pointer, clientX: 300 });
  expect(pane("Atlas").getByText("Скопировать 1 файл")).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  fireEvent.pointerUp(window, { ...pointer, clientX: 300 });
  expect(screen.queryByText("Скопировать 1 файл")).toBeNull();
  expect(calls.external).not.toHaveBeenCalled();
});
it("продолжает после совпадения имени и сообщает, какие файлы остались на месте", async () => {
  const { user, calls } = await setup();
  calls.external.mockResolvedValueOnce({
    ...success,
    count: 3,
    sent: 2,
    errors: ["memo.txt — уже есть"],
  });
  await user.click(pane(local).getByText("memo.txt"));
  await user.keyboard("{Control>}a{/Control}");
  await user.click(button("Отправить"));
  const message = await screen.findByRole("alert");
  expect(message.textContent).toContain("Скопировано 2 из 3");
  expect(message.textContent).toContain("memo.txt — уже есть");
  expect(calls.external.mock.lastCall![0].request.source.items).toHaveLength(3);
  expect(playSuccess).not.toHaveBeenCalled();
});

it("останавливает активную передачу и не начинает следующий файл", async () => {
  const { user, calls } = await setup();
  let stop!: () => void;
  calls.external.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        stop = () => resolve({ ...success, count: 3, sent: 0, stopped: true });
      }),
  );
  await user.click(pane(local).getByText("memo.txt"));
  await user.keyboard("{Control>}a{/Control}");
  await user.click(button("Отправить"));
  await user.click(button("Остановить"));
  stop();
  await screen.findByText("Остановлено · Скопировано 0 из 3");
  const token = calls.external.mock.lastCall![0].request.token;
  expect(calls.cancel).toHaveBeenCalledWith({ id: "session-a", token });
  expect(calls.external).toHaveBeenCalledTimes(1);
  expect(playSuccess).not.toHaveBeenCalled();
});

it("запрашивает подтверждение на каждую новую правку и сохраняет на исходном сервере после смены панели", async () => {
  const { user, calls, connect } = await setup();
  await connect();
  let revision: string | null = "first";
  calls.check.mockImplementation(() => [{ editId: "draft", revision, error: null }]);
  await user.dblClick(pane("Vega").getByText("config.toml"));
  expect(calls.open).toHaveBeenCalledWith({
    id: "session-b",
    request: { name: "config.toml", dir: "/dest", editor: "system", token: expect.any(String) },
    progress: expect.anything(),
  });
  await user.click(await screen.findByText("Позже"));
  await user.click(choose("Vega"));
  await user.click(screen.getByRole("option", { name: local }));
  await screen.findByText("memo.txt");
  await waitFor(() => expect(calls.check.mock.calls.length).toBeGreaterThan(1), { timeout: 2200 });
  expect(screen.queryByText("Сохранить на сервер")).toBeNull();
  expect(calls.logout).not.toHaveBeenCalled();
  expect(calls.save).not.toHaveBeenCalled();
  revision = "second";
  await screen.findByText("Сохранить на сервер", {}, { timeout: 2000 });
  calls.save.mockImplementationOnce(async () => {
    revision = null;
  });
  await user.click(button("Сохранить на сервер"));
  await screen.findByText(/Сохранено на Vega/);
  expect(calls.save).toHaveBeenCalledWith(
    expect.objectContaining({ id: "session-b", editId: "draft", revision: "second" }),
  );
  expect(playSuccess).toHaveBeenCalledTimes(1);
  await user.click(button("Завершить редактирование · config.toml"));
  await waitFor(() => expect(calls.logout).toHaveBeenCalledWith({ id: "session-b" }));
  expect(calls.tracking).toHaveBeenLastCalledWith("session-a", null);
});

it("сообщает о конфликте и сохраняет доступ к локальной копии", async () => {
  const { user, calls } = await setup();
  calls.check.mockReturnValue([{ editId: "draft", revision: "v1", error: null }]);
  calls.save.mockRejectedValueOnce("Файл на сервере изменился");
  await user.click(pane("Atlas").getByText("b"));
  await user.keyboard("{F4}");
  await user.click(await screen.findByText("Сохранить на сервер"));
  await screen.findByText("Файл на сервере изменился");
  expect(button("Показать в папке · b")).toBeTruthy();
  expect(calls.finish).not.toHaveBeenCalled();
  expect(playSuccess).not.toHaveBeenCalled();
});

it("показывает полный путь назначения и склоняет счётчик", () => {
  expect(targetPath("C:\\Work", true, "drop")).toBe("C:\\Work\\drop");
  expect(targetPath("/srv/site", false, "..")).toBe("/srv");
  expect(targetPath("/", false, "test")).toBe("/test");
  expect([1, 2, 11, 14, 21, 32, 115].map(fileCount)).toEqual([
    "1 файл",
    "2 файла",
    "11 файлов",
    "14 файлов",
    "21 файл",
    "32 файла",
    "115 файлов",
  ]);
});

const menuItem = (name: string) => screen.getByRole("menuitem", { name });

it("открывает меню папки без перехода и переименовывает её на втором сервере", async () => {
  const { calls, user, connect } = await setup();
  await connect();
  const target = pane("Vega").getByText("out");
  expect(fireEvent.contextMenu(target, { clientX: 480, clientY: 200 })).toBe(false);
  expect(calls.folder).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("menuitem", { name: "Скачать в…" })).toBeNull();
  await user.click(menuItem("Переименовать"));
  const field = screen.getByLabelText("Новое имя") as HTMLInputElement;
  expect(field.value).toBe("out");
  await user.clear(field);
  await user.type(field, "../data");
  expect(
    (
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Переименовать",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  await user.clear(field);
  await user.type(field, "Архив{Enter}");
  await screen.findByText("Переименовано · Архив");
  expect(calls.action).toHaveBeenCalledWith({
    location: { id: "session-b", dir: "/dest", local: false },
    action: {
      kind: "rename",
      name: "Архив",
      item: expect.objectContaining({ directory: true, name: "out" }),
    },
  });
  expect(calls.folder).toHaveBeenLastCalledWith({ id: "session-b", path: "/dest" });
});

it("F2 выделяет только имя файла, Delete запрашивает подтверждение, Esc закрывает меню", async () => {
  const { calls, user } = await setup();
  const file = pane(local).getByText("memo.txt");
  await user.click(file);
  await user.keyboard("{F2}");
  const input = screen.getByLabelText("Новое имя") as HTMLInputElement;
  expect(input.value.slice(input.selectionStart!, input.selectionEnd!)).toBe("memo");
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Отмена" }));
  await user.click(file);
  await user.keyboard("{Shift>}{F10}{/Shift}");
  expect(menuItem("Переименовать")).toBeTruthy();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(file.closest("button"));
  await user.keyboard("{Delete}");
  const dialog = within(screen.getByRole("dialog"));
  expect(calls.action).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(dialog.getByRole("button", { name: "Отмена" }));
  await user.click(dialog.getByRole("button", { name: "Удалить" }));
  expect(calls.action).toHaveBeenCalledWith({
    location: { id: "session-a", dir: "C:\\Work", local: true },
    action: { kind: "delete", items: [expect.objectContaining({ name: "memo.txt" })] },
  });
});

it("ПКМ сохраняет группу, экспортирует её, а на пустом месте создаёт папку", async () => {
  const { calls, user } = await setup();
  const first = pane("Atlas").getByText("a");
  await user.click(first);
  await user.keyboard("{Control>}");
  await user.click(pane("Atlas").getByText("c"));
  await user.keyboard("{/Control}");
  fireEvent.contextMenu(first);
  expect(screen.queryByRole("menuitem", { name: "Переименовать" })).toBeNull();
  await user.click(menuItem("Копировать"));
  expect(calls.clipboard).toHaveBeenCalledWith(
    expect.objectContaining({
      cut: false,
      items: [expect.objectContaining({ name: "a" }), expect.objectContaining({ name: "c" })],
    }),
  );
  await screen.findByText(/Скопировано · 2/);
  fireEvent.contextMenu(first.closest(".file-list")!);
  expect(screen.queryByRole("menuitem", { name: "Удалить…" })).toBeNull();
  await user.click(menuItem("Новая папка"));
  await user.type(screen.getByLabelText("Имя папки"), "Новая{Enter}");
  expect(calls.action).toHaveBeenCalledWith(
    expect.objectContaining({ action: { kind: "create", name: "Новая" } }),
  );
});

it("направляет Ctrl+X и Ctrl+V в активный каталог после перехода, не перехватывает текст", async () => {
  const { calls, user } = await setup();
  await user.click(pane("Atlas").getByText("b"));
  await user.keyboard("{Control>}x{/Control}");
  await screen.findByText(/Вырезано · 1/);
  expect(calls.clipboard).toHaveBeenCalledWith(expect.objectContaining({ cut: true }));
  await user.click(pane("Atlas").getByText("conf"));
  await screen.findByTitle("/src/conf");
  await waitFor(() => expect(document.activeElement?.classList.contains("file-list")).toBe(true));
  await user.keyboard("{Control>}v{/Control}");
  expect(calls.external).toHaveBeenCalledWith(
    expect.objectContaining({
      request: expect.objectContaining({
        location: { id: "session-a", dir: "/src/conf", local: false },
        source: { kind: "paste" },
        child: null,
      }),
    }),
  );
  await user.click(button("Фильтр · Atlas"));
  await user.type(screen.getByRole("searchbox"), "a");
  await user.keyboard("{Control>}c{/Control}{Control>}v{/Control}{Delete}");
  expect(calls.clipboard).toHaveBeenCalledTimes(1);
  expect(calls.external).toHaveBeenCalledTimes(1);
  expect(calls.action).not.toHaveBeenCalled();
});

it("перетаскивание в пределах панели перемещает группу в папку", async () => {
  const { calls, user } = await setup();
  const first = pane("Atlas").getByText("a").closest("button")!;
  await user.click(first);
  await user.keyboard("{Shift>}");
  await user.click(pane("Atlas").getByText("b"));
  await user.keyboard("{/Shift}");
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => pane("Atlas").getByText("conf"),
  });
  const opts = { button: 0, pointerId: 6, isPrimary: true, clientY: 40 };
  fireEvent.pointerDown(first, { ...opts, clientX: 20 });
  fireEvent.pointerMove(window, { ...opts, clientX: 70 });
  expect(pane("Atlas").getByText("Переместить 2 файла")).toBeTruthy();
  fireEvent.pointerUp(window, { ...opts, clientX: 70 });
  await screen.findByText("Перемещено объектов — 2");
  expect(calls.external.mock.lastCall![0].request).toMatchObject({
    source: { kind: "move", path: "/src/conf", items: [{ name: "a" }, { name: "b" }] },
  });
  expect(calls.action).not.toHaveBeenCalled();
});

it("принимает только одноразовый билет ОС на нужной панели с учётом масштаба", async () => {
  vi.stubGlobal("isTauri", true);
  vi.stubGlobal("devicePixelRatio", 1.5);
  const { calls, connect } = await setup();
  await connect();
  const folder = pane("Vega").getByText("out");
  const at = vi.fn(() => folder);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: at });
  const payload = { position: { x: 450, y: 210 }, count: 2 };
  await act(async () => emit("file-drop", { ...payload, kind: "enter" }));
  expect(pane("Vega").getByText("Загрузить 2 файла")).toBeTruthy();
  expect(at).toHaveBeenCalledWith(300, 140);
  await act(async () => emit("file-drop", { ...payload, kind: "leave" }));
  expect(screen.queryByText("Загрузить 2 файла")).toBeNull();
  expect(calls.external).not.toHaveBeenCalled();
  await act(async () => emit("file-drop", { ...payload, kind: "drop", ticket: "test-drop" }));
  expect(calls.external).toHaveBeenCalledTimes(1);
  expect(calls.external).toHaveBeenCalledWith(
    expect.objectContaining({
      request: {
        owner: "session-a",
        style: "parentheses",
        location: { id: "session-b", local: false, dir: "/dest" },
        source: { kind: "drop", ticket: "test-drop" },
        child: "out",
        token: expect.any(String),
      },
    }),
  );
});

it("при выходе мыши за окно передаёт выделение в Windows только один раз", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows NT 10.0");
  const { calls } = await setup();
  const first = pane("Atlas").getByText("a").closest("button")!;
  const pointer = { pointerId: 5, isPrimary: true, button: 0, buttons: 1, clientY: 60 };
  fireEvent.pointerDown(first, { ...pointer, clientX: 120 });
  fireEvent.pointerMove(window, { ...pointer, clientX: -7 });
  await screen.findByText("Передано в Проводник · 1 файл");
  fireEvent.pointerUp(window, { ...pointer, buttons: 0, clientX: 120 });
  expect(calls.drag).toHaveBeenCalledTimes(1);
  expect(calls.external).not.toHaveBeenCalled();
});

const comparison = {
  ticket: "unique-ticket",
  name: "memo.txt",
  duplicateName: "memo_2.txt",
  sourceSize: 10,
  existingSize: 10,
  canReplace: true,
  samePath: false,
  directory: false,
  identical: true,
};
const progressEvent = { name: "memo.txt", phase: "copy", index: 0, count: 1, done: 5, size: 10 };

it.each([
  ["duplicate", /Сохранить оба/],
  ["replace", /Заменить/],
  ["skip", /Пропустить/],
  ["cancel", /Отменить передачу/],
] as const)(
  "сравнивает файлы и разрешает конфликт по одноразовому билету · %s",
  async (choice, label) => {
    const { calls, user } = await setup({ ...defaults, duplicateStyle: "underscore" });
    let finish!: (value: typeof success) => void;
    calls.external.mockImplementationOnce(async ({ progress }) => {
      progress.onmessage({ ...progressEvent, phase: "compare" });
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    await user.click(pane(local).getByText("memo.txt"));
    await user.click(button("Отправить"));
    const { request, progress } = calls.external.mock.lastCall![0];
    expect(request.style).toBe("underscore");
    expect(screen.getByText(/Сверяем содержимое/)).toBeTruthy();
    expect(screen.getByText("50%")).toBeTruthy();
    expect((screen.getByRole("progressbar") as HTMLProgressElement).value).toBe(5);
    act(() => progress.onmessage({ ...progressEvent, phase: "waiting", conflict: comparison }));
    const dialog = within(screen.getByRole("dialog", { name: "Файл уже существует" }));
    expect(dialog.getByRole("alert").textContent).toContain("Файлы одинаковые");
    expect(dialog.getByText("memo_2.txt")).toBeTruthy();
    expect(document.activeElement).toBe(dialog.getByRole("button", { name: /Пропустить/ }));
    await user.click(dialog.getByRole("button", { name: label }));
    expect(calls.resolve).toHaveBeenCalledWith({ ticket: "unique-ticket", choice });
    expect(screen.queryByRole("dialog")).toBeNull();
    const stopped = choice === "cancel";
    const skipped = choice === "skip" ? 1 : 0;
    await act(async () => finish({ ...success, sent: stopped || skipped ? 0 : 1, stopped, skipped }));
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(calls.lock).toHaveBeenLastCalledWith("session-a", false);
    if (stopped || skipped) expect(playSuccess).not.toHaveBeenCalled();
    if (skipped) expect(screen.getByText(/Пропущено 1/)).toBeTruthy();
  },
);

it("не считает одинаковый размер совпадением хешей, не предлагает замену папки и отменяет по Esc", async () => {
  const { user, calls } = await setup();
  let end!: () => void;
  calls.external.mockImplementationOnce(async ({ progress }) => {
    progress.onmessage({
      ...progressEvent,
      phase: "waiting",
      conflict: { ...comparison, canReplace: false, identical: false },
    });
    return new Promise((resolve) => {
      end = () => resolve({ ...success, sent: 0, stopped: true });
    });
  });
  fireEvent.contextMenu(pane(local).getByText("memo.txt"));
  await user.click(menuItem("Копировать в папку…"));
  expect(calls.external.mock.lastCall![0].request).toMatchObject({
    source: { kind: "download", items: [{ name: "memo.txt" }] },
    location: { local: true, dir: "C:\\Work" },
  });
  expect(screen.queryByText("Файлы одинаковые")).toBeNull();
  expect(screen.queryByRole("button", { name: /Заменить/ })).toBeNull();
  fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  expect(calls.resolve).toHaveBeenCalledWith({ ticket: comparison.ticket, choice: "cancel" });
  await act(async () => end());
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it("останавливает зависшее перетаскивание локального файла в Проводник и освобождает вкладку", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows NT 10.0");
  const { user, calls } = await setup();
  // Explorer never returns the drop result, but the native cancellation is acknowledged.
  calls.drag.mockImplementationOnce(() => new Promise<boolean>(() => {}));
  const first = pane(local).getByText("memo.txt").closest("button")!;
  const pointer = { pointerId: 6, isPrimary: true, button: 0, buttons: 1, clientY: 60 };
  fireEvent.pointerDown(first, { ...pointer, clientX: 120 });
  fireEvent.pointerMove(window, { ...pointer, clientX: -7 });
  expect(screen.getByText(/Перетащите в Проводник/)).toBeTruthy();
  expect(screen.getByRole("progressbar").hasAttribute("value")).toBe(false);
  await user.click(button("Остановить"));
  await screen.findByText("Передача отменена");
  const token = (calls.drag.mock.lastCall![0].job as { token: string }).token;
  expect(calls.cancel).toHaveBeenCalledWith({ id: "session-a", token });
  expect(calls.lock).toHaveBeenLastCalledWith("session-a", false);
  expect(screen.queryByRole("progressbar")).toBeNull();
  await user.click(first);
  expect(button("Отправить")).toBeTruthy();
});

it("показывает байты и отмену при вставке из SFTP в Проводник после Ctrl+C", async () => {
  const { user, calls } = await setup();
  await user.click(pane("Atlas").getByText("a"));
  await user.keyboard("{Control>}c{/Control}");
  const { progress, job } = calls.clipboard.mock.lastCall![0];
  act(() => progress.onmessage({ ...progressEvent, phase: "explorer" }));
  expect(screen.getByText("50%")).toBeTruthy();
  await user.click(button("Остановить"));
  expect(calls.cancel).toHaveBeenCalledWith({ id: "session-a", token: job.token });
  act(() => progress.onmessage({ ...progressEvent, phase: "cancelled" }));
  expect(screen.getByText("Передача в Проводник отменена")).toBeTruthy();
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it("сбрасывает историю второй панели при замене сервера компьютером", async () => {
  const { user, connect, calls } = await setup();
  await connect();
  await user.click(pane("Vega").getByText("out"));
  await waitFor(() =>
    expect(calls.folder).toHaveBeenLastCalledWith({ id: "session-b", path: "/dest/out" }),
  );
  await user.click(choose("Vega"));
  await user.click(screen.getByRole("option", { name: local }));
  await screen.findByText("memo.txt");
  const before = calls.folder.mock.calls.length;
  fireEvent.mouseDown(pane(local).getByText("memo.txt"), { button: 3 });
  expect(calls.folder.mock.calls.length).toBe(before);
  expect(screen.queryByText("Открываем каталог…")).toBeNull();
});

it("переиспользует одну строку при открытии нескольких копий и переключает доступные действия", async () => {
  const { user, calls } = await setup();
  const bar = document.querySelector(".file-status")!;
  expect(bar.textContent).toBe("");
  calls.open.mockImplementation(({ request }) => ({
    editId: (request as { name: string }).name,
    localPath: "temp",
    opened: true,
  }));
  calls.check.mockImplementation(() =>
    ["a", "b"].map((editId) => ({ editId, revision: null, error: null })),
  );
  await user.dblClick(pane("Atlas").getByText("a"));
  await screen.findByRole("button", { name: "Завершить редактирование · a" });
  await user.dblClick(pane("Atlas").getByText("b"));
  await screen.findByRole("button", { name: "Завершить редактирование · b" });
  expect(document.querySelector(".file-status")).toBe(bar);
  expect(bar.querySelectorAll(".file-edit")).toHaveLength(1);
  await user.click(button("Следующий открытый файл"));
  expect(button("Завершить редактирование · a")).toBeTruthy();
  await user.click(pane("Atlas").getByText("c"));
  expect(button("Скачать")).toBeTruthy();
  await user.click(button("Открытые файлы"));
  expect(button("Завершить редактирование · b")).toBeTruthy();
  expect(document.querySelectorAll(".file-status")).toHaveLength(1);
});
