// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaults, palettes } from "./preferences";
import TerminalView from "./TerminalView";

const fake = vi.hoisted(() => ({
  disconnected: false,
  output: (_: ArrayBuffer) => {},
  key: (_: KeyboardEvent) => true,
  invoke: vi.fn(),
  input: vi.fn(),
  write: vi.fn(),
  focus: vi.fn(),
  selection: "",
  writeText: vi.fn(),
  readText: vi.fn(),
  tauri: false,
  paste: vi.fn(),
  dispose: vi.fn(),
  options: {},
}));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => fake.tauri,
  invoke: fake.invoke,
  Channel: class {
    constructor(receive: typeof fake.output) {
      fake.output = receive;
    }
  },
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    open() {}
    loadAddon() {}
    clearTextureAtlas() {}
    refresh() {}
    onWriteParsed() {
      return { dispose: vi.fn() };
    }
    onScroll() {
      return { dispose: vi.fn() };
    }
    buffer = {
      active: { type: "normal", viewportY: 0, getLine: () => undefined },
      onBufferChange: () => ({ dispose: vi.fn() }),
    };
    attachCustomKeyEventHandler(callback: typeof fake.key) {
      fake.key = callback;
    }
    onBell() {}
    onResize() {
      return { dispose: vi.fn() };
    }
    onData(callback: (data: string) => void) {
      fake.input.mockImplementation((text: string) => callback(text));
    }
    focus = fake.focus;
    modes = { mouseTrackingMode: "none" };
    hasSelection() {
      return !!fake.selection;
    }
    getSelection() {
      return fake.selection;
    }
    input = fake.input;
    write = fake.write;
    set options(settings: object) {
      fake.options = settings;
    }
    get options() {
      return fake.options;
    }
    paste = fake.paste;
    dispose = fake.dispose;
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    clearDecorations() {}
  },
}));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    dispose() {}
    onContextLoss() {}
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  fake.selection = "";
  fake.tauri = false;
  fake.readText.mockResolvedValue("clipboard");
  fake.writeText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: fake.writeText, readText: fake.readText },
    configurable: true,
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(document, "fonts", { value: { load: async () => [] }, configurable: true });
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  fake.invoke.mockImplementation(async (name: string) =>
    name === "shell_disconnected" ? fake.disconnected : undefined,
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const props = {
  id: "session",
  visible: true,
  search: false,
  toggleSearch: vi.fn(),
  prefs: defaults,
  changeControls: vi.fn(),
  onReady: vi.fn(),
};

it("меняет вид терминала и режим рендеринга без перезапуска сеанса", async () => {
  const { rerender } = render(<TerminalView {...props} />);
  await waitFor(() => expect(fake.invoke).toHaveBeenCalledWith("start_terminal", expect.anything()));
  await waitFor(() => expect(props.onReady).toHaveBeenCalledTimes(1));
  rerender(
    <TerminalView
      {...props}
      prefs={{
        ...defaults,
        webgl: false,
        palette: "wave",
        fontSize: 18,
        fontFamily: "Source Code Pro Medium",
        scrollback: 40000,
      }}
    />,
  );
  expect(fake.options).toMatchObject({
    theme: palettes.wave,
    fontSize: 18,
    fontWeight: 500,
    fontFamily: expect.stringContaining("Source Code Pro"),
    scrollback: 40000,
  });
  expect(fake.invoke).toHaveBeenCalledTimes(1);
  expect(fake.dispose).not.toHaveBeenCalled();
});

it("при вставке проверяет даже одиночный перенос строки в конце и ждёт подтверждения", () => {
  const { container } = render(<TerminalView {...props} />);
  const box = container.querySelector(".term-box")!;
  const paste = () => fireEvent.paste(box, { clipboardData: { getData: () => "example\n" } });
  expect(paste()).toBe(false);
  fireEvent.click(screen.getByText("Отмена"));
  expect(fake.paste).not.toHaveBeenCalled();
  paste();
  fireEvent.click(screen.getByText("Вставить"));
  expect(fake.paste).toHaveBeenCalledExactlyOnceWith("example\n");
});

it("открывает список шаблонов без отправки текста и вставляет только по кнопке", async () => {
  render(
    <TerminalView
      {...props}
      prefs={{ ...defaults, snippetSuggestions: true, snippets: ["git status"] }}
    />,
  );
  await waitFor(() => expect(fake.invoke).toHaveBeenCalledWith("start_terminal", expect.anything()));
  act(() => {
    fake.key(new KeyboardEvent("keydown", { code: "Space", ctrlKey: true, shiftKey: true }));
  });
  const search = screen.getByLabelText("Найти команду");
  fireEvent.keyDown(search, { code: "Enter", key: "Enter" });
  expect(fake.paste).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Вставить без Enter"));
  expect(fake.paste).toHaveBeenCalledExactlyOnceWith("git status");
});

it("передаёт EOF скрытой вкладке один раз и оживляет её после перезапуска локального терминала", async () => {
  const notify = vi.fn();
  render(<TerminalView {...props} visible={false} onEndedChange={notify} />);
  await waitFor(() => expect(props.onReady).toHaveBeenCalledOnce());
  const firstOutput = fake.output;
  act(() => {
    firstOutput(new ArrayBuffer(0));
    firstOutput(new ArrayBuffer(0));
  });
  expect(notify).toHaveBeenCalledExactlyOnceWith(true);
  expect(fake.options).toMatchObject({ disableStdin: true });
  expect(fake.write).toHaveBeenCalledExactlyOnceWith("\x1b[?25l");
  fireEvent.click(screen.getByText("Открыть терминал заново"));
  await waitFor(() => expect(props.onReady).toHaveBeenCalledTimes(2));
  expect(notify).toHaveBeenLastCalledWith(false);
  act(() => firstOutput(new ArrayBuffer(0)));
  expect(notify).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("Сеанс завершён")).toBeNull();
  act(() => fake.output(new ArrayBuffer(0)));
  expect(notify).toHaveBeenCalledTimes(3);
  expect(notify).toHaveBeenLastCalledWith(true);
});

it("сообщает об окончании и при ошибке запуска оболочки", async () => {
  const notify = vi.fn();
  fake.invoke.mockRejectedValueOnce("Не удалось запустить оболочку");
  render(<TerminalView {...props} onEndedChange={notify} />);
  await screen.findByText("Не удалось запустить оболочку");
  expect(props.onReady).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledExactlyOnceWith(true);
});

it.each(["bs", "del"] as const)(
  "применяет код Backspace %s к обычному нажатию на этом хосте",
  async (backspace) => {
    render(<TerminalView {...props} backspace={backspace} />);
    await waitFor(() => expect(props.onReady).toHaveBeenCalledOnce());
    expect(fake.key(new KeyboardEvent("keydown", { key: "Backspace", ctrlKey: true }))).toBe(true);
    expect(fake.key(new KeyboardEvent("keydown", { key: "Backspace" }))).toBe(false);
    expect(fake.key(new KeyboardEvent("keyup", { key: "Backspace" }))).toBe(false);
    expect(fake.input).toHaveBeenCalledExactlyOnceWith(backspace === "bs" ? "\x08" : "\x7f", true);
  },
);

it.each([false, true])(
  "переподключает только при обрыве транспорта, разрыв SSH = %s",
  async (disconnected) => {
    fake.disconnected = disconnected;
    const reconnect = vi.fn();
    const { container } = render(
      <TerminalView {...props} prefs={{ ...defaults, autoReconnect: true }} reconnect={reconnect} />,
    );
    Object.defineProperty(container.querySelector(".term-box"), "clientWidth", { value: 800 });
    await waitFor(() => expect(fake.invoke).toHaveBeenCalledWith("start_terminal", expect.anything()));
    await act(async () => fake.output(new ArrayBuffer(0)));
    expect(fake.invoke).toHaveBeenCalledWith("shell_disconnected", { id: "session" });
    expect(reconnect).toHaveBeenCalledTimes(disconnected ? 1 : 0);
  },
);

const classic = { ...defaults, terminalControls: "classic" } as const;

async function start(prefs = defaults) {
  const view = render(<TerminalView {...props} prefs={prefs} />);
  const box = view.container.querySelector(".term-box")!;
  Object.defineProperty(box, "clientWidth", { value: 800, configurable: true });
  await waitFor(() => expect(props.onReady).toHaveBeenCalledTimes(1));
  return { ...view, box };
}

function press(code: string, extra: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    ctrlKey: true,
    cancelable: true,
    code,
    key: code === "KeyC" ? "с" : "м",
    ...extra,
  });
  act(() => expect(fake.key(event)).toBe(false));
  expect(event.defaultPrevented).toBe(true);
}

it("копирует выделение после отпускания даже вне окна xterm и при перехвате событий приложением", async () => {
  const { box } = await start(classic);
  const surface = document.createElement("div");
  box.appendChild(surface);
  surface.addEventListener("mousedown", (e) => e.stopPropagation());
  document.body.addEventListener("mouseup", (e) => e.stopPropagation(), { once: true });
  fake.selection = "тест\n  текст";
  fireEvent.mouseUp(document.body);
  expect(fake.writeText).not.toHaveBeenCalled();
  fireEvent.mouseDown(surface, { button: 0 });
  expect(fake.writeText).not.toHaveBeenCalled();
  fireEvent.mouseUp(document.body, { button: 0 });
  await screen.findByText("Скопировано");
  expect(fake.writeText).toHaveBeenCalledExactlyOnceWith(fake.selection);
  fake.selection = "";
  fireEvent.mouseDown(surface);
  fireEvent.mouseUp(surface);
  fake.selection = "результат поиска";
  fireEvent.mouseUp(surface);
  expect(fake.writeText).toHaveBeenCalledTimes(1);
});

it("в классическом режиме вставляет ПКМ и пропускает Ctrl+C и Ctrl+V в сеанс ровно один раз", async () => {
  const { box } = await start(classic);
  fake.selection = "есть выделение";
  press("KeyC");
  press("KeyV");
  press("KeyV", { repeat: true });
  act(() => {
    fake.key(new KeyboardEvent("keyup", { ctrlKey: true, code: "KeyC" }));
  });
  await waitFor(() =>
    expect(
      fake.invoke.mock.calls.filter(([cmd]) => cmd === "terminal_input").map(([, args]) => args.data),
    ).toEqual(["\x03", "\x16"]),
  );
  expect(fake.writeText).not.toHaveBeenCalled();
  expect(fake.readText).not.toHaveBeenCalled();
  expect(fireEvent.contextMenu(box, { button: 2 })).toBe(false);
  await waitFor(() => expect(fake.paste).toHaveBeenCalledExactlyOnceWith("clipboard"));
  fireEvent.contextMenu(box, { button: 2, shiftKey: true });
  expect(fake.readText).toHaveBeenCalledTimes(1);
  press("KeyC", { shiftKey: true });
  press("KeyV", { shiftKey: true });
  await waitFor(() => expect(fake.paste).toHaveBeenCalledTimes(2));
  expect(fake.writeText).toHaveBeenCalledExactlyOnceWith(fake.selection);
  expect(fake.input).toHaveBeenCalledTimes(2);
});

it("в адаптированном режиме Ctrl+C никогда не прерывает программу, Ctrl+V вставляет, мышь не трогает буфер", async () => {
  const { box } = await start();
  press("KeyC");
  expect(screen.getByText("Сначала выделите текст")).toBeTruthy();
  fake.selection = "выделение";
  fireEvent.mouseDown(box);
  fireEvent.mouseUp(document);
  fireEvent.contextMenu(box, { button: 2 });
  expect(fake.readText).not.toHaveBeenCalled();
  expect(fake.writeText).not.toHaveBeenCalled();
  press("KeyC");
  expect(fake.writeText).toHaveBeenCalledExactlyOnceWith("выделение");
  press("KeyV");
  await waitFor(() => expect(fake.paste).toHaveBeenCalledExactlyOnceWith("clipboard"));
  expect(fake.input).not.toHaveBeenCalled();
  expect(fake.invoke).not.toHaveBeenCalledWith("terminal_input", expect.anything());
  expect(fake.key(new KeyboardEvent("keydown", { ctrlKey: true, altKey: true, code: "KeyV" }))).toBe(
    true,
  );
});

it.each(["classic", "adapted"] as const)(
  "запрашивает подтверждение до вставки с переносом строки в режиме %s",
  async (terminalControls) => {
    const { box } = await start({ ...defaults, terminalControls });
    fake.readText.mockResolvedValue("echo 1\r\n");
    if (terminalControls === "classic") fireEvent.contextMenu(box, { button: 2 });
    else press("KeyV");
    await screen.findByRole("dialog");
    expect(fake.paste).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Вставить" }));
    expect(fake.paste).toHaveBeenCalledExactlyOnceWith("echo 1\r\n");
  },
);

it("защищает от отложенной вставки в скрывшийся или закрытый терминал", async () => {
  const { box, unmount } = await start();
  let resolve!: (v: string) => void;
  fake.readText.mockReturnValue(
    new Promise<string>((done) => {
      resolve = done;
    }),
  );
  press("KeyV");
  Object.defineProperty(box, "clientWidth", { value: 0 });
  await act(async () => resolve("не отправлять"));
  expect(fake.paste).not.toHaveBeenCalled();
  unmount();
  expect(fake.dispose).toHaveBeenCalledTimes(1);
});

it("использует системный ввод Windows только по жесту пользователя в активном терминале", async () => {
  const { box } = await start(classic);
  fake.tauri = true;
  const old = navigator.platform;
  Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true });
  try {
    fake.invoke.mockResolvedValue("из Windows");
    expect(fake.invoke).not.toHaveBeenCalledWith("terminal_clipboard", expect.anything());
    fireEvent.contextMenu(box, { button: 2 });
    await waitFor(() => expect(fake.paste).toHaveBeenCalledExactlyOnceWith("из Windows"));
    expect(fake.invoke).toHaveBeenCalledWith("terminal_clipboard", { id: props.id });
    expect(fake.readText).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(navigator, "platform", { value: old, configurable: true });
  }
});

it("кнопки отправляют управляющие символы при любом режиме, смена управления не перезапускает сеанс", async () => {
  const { rerender } = await start();
  const send = () => {
    fireEvent.click(screen.getByRole("button", { name: "Отправить Ctrl+C" }));
    fireEvent.click(screen.getByRole("button", { name: "Отправить Ctrl+V" }));
  };
  send();
  fireEvent.click(screen.getByRole("button", { name: "Управление · Адаптированное" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Классическое" }));
  expect(props.changeControls).toHaveBeenCalledExactlyOnceWith("classic");
  rerender(<TerminalView {...props} prefs={classic} />);
  send();
  press("KeyC");
  await waitFor(() =>
    expect(
      fake.invoke.mock.calls.filter(([cmd]) => cmd === "terminal_input").map(([, args]) => args.data),
    ).toEqual(["\x03", "\x16", "\x03", "\x16", "\x03"]),
  );
  expect(fake.dispose).not.toHaveBeenCalled();
  expect(fake.readText).not.toHaveBeenCalled();
  expect(fake.writeText).not.toHaveBeenCalled();
  expect(props.onReady).toHaveBeenCalledTimes(1);
  act(() => fake.output(new ArrayBuffer(0)));
  expect(screen.queryByRole("button", { name: "Отправить Ctrl+C" })).toBeNull();
});

it("показывает ошибку недоступного буфера и не отправляет Ctrl+C при ошибке", async () => {
  await start();
  fake.selection = "test";
  fake.writeText.mockRejectedValueOnce(new Error("denied"));
  press("KeyC");
  await screen.findByText("Не удалось скопировать текст");
  expect(fake.input).not.toHaveBeenCalled();
});

it("сохраняет порядок при двух медленных вставках и быстром нажатии Enter", async () => {
  await start();
  let first!: (text: string) => void, second!: (text: string) => void;
  fake.readText
    .mockReturnValueOnce(new Promise<string>((resolve) => (first = resolve)))
    .mockReturnValueOnce(new Promise<string>((resolve) => (second = resolve)));
  fake.paste
    .mockImplementationOnce((text: string) => fake.input(text, true))
    .mockImplementationOnce((text: string) => fake.input(text, true));
  press("KeyV");
  fake.input(" ", true);
  press("KeyV");
  fake.input("\r", true);
  await act(async () => second("second"));
  expect(fake.paste).not.toHaveBeenCalled();
  await act(async () => first("first"));
  await waitFor(() =>
    expect(
      fake.invoke.mock.calls.filter(([cmd]) => cmd === "terminal_input").map(([, args]) => args.data),
    ).toEqual(["first", " ", "second", "\r"]),
  );
});

it("не передаёт опережающий Enter до подтверждения многострочной вставки, отменяет чтение при потере фокуса", async () => {
  await start();
  let finish!: (text: string) => void;
  fake.readText.mockReturnValueOnce(new Promise<string>((resolve) => (finish = resolve)));
  press("KeyV");
  fake.input("\r", true);
  await act(async () => finish("ls\npwd"));
  expect(fake.invoke).not.toHaveBeenCalledWith("terminal_input", expect.anything());
  fireEvent.click(await screen.findByText("Отмена"));
  fake.readText.mockReturnValueOnce(new Promise<string>((resolve) => (finish = resolve)));
  press("KeyV");
  fireEvent.blur(window);
  await act(async () => finish("pwd"));
  expect(fake.paste).not.toHaveBeenCalled();
  expect(fake.invoke).not.toHaveBeenCalledWith("terminal_input", expect.anything());
});

it.each(["classic", "adapted"] as const)(
  "Ctrl+R ищет команды в оболочке ровно один раз в режиме %s",
  async (terminalControls) => {
    await start({ ...defaults, terminalControls });
    press("KeyR", { key: "к" });
    act(() => {
      fake.key(new KeyboardEvent("keyup", { ctrlKey: true, code: "KeyR" }));
    });
    await waitFor(() =>
      expect(
        fake.invoke.mock.calls.filter(([cmd]) => cmd === "terminal_input").map(([, args]) => args.data),
      ).toEqual(["\x12"]),
    );
  },
);
