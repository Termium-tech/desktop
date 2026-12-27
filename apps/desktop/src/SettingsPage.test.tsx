// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { SettingsPage } from "./SettingsPage";
import { defaults, readSettings, shortcutMatches, writeSettings } from "./preferences";
import { highlightViewport } from "./terminalHighlights";
import { ruleInk } from "./highlightRules";
import { palettes } from "./themes";
import type { Terminal } from "@xterm/xterm";

const button = (name: string) => screen.getByRole("button", { name });

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
});
afterEach(() => {
  cleanup();
  clearMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Panel({ initialSection = "account" }: { initialSection?: string }) {
  const [settings, update] = useState(readSettings);
  return (
    <SettingsPage
      account={<span>Мой профиль</span>}
      settings={settings}
      initialSection={initialSection}
      update={(s) => {
        update(s);
        writeSettings(s);
      }}
      close={vi.fn()}
    />
  );
}

it.each([
  ["MacIntel", "aarch64", "macOS · Apple Silicon"],
  ["MacIntel", "x86_64", "macOS · Intel"],
  ["MacIntel", undefined, "macOS"],
  ["Win32", "x86_64", "Windows x64"],
])("подставляет архитектуру сборки для %s и %s", async (platform, arch, label) => {
  const user = userEvent.setup();
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  vi.stubGlobal("__TERMIUM_ARCH__", arch);
  render(<Panel initialSection="bug" />);
  const firstLine = (screen.getByLabelText("Текст обращения") as HTMLTextAreaElement).value.split(
    "\n",
  )[0];
  expect(firstLine).toMatch(new RegExp(" · " + label + "$"));
  await user.click(button("О приложении"));
  expect(screen.getByText(new RegExp("Версия .* · " + label + "$"))).toBeTruthy();
});

it("обе формы указывают Telegram и открывают профиль без отправки черновика", async () => {
  const user = userEvent.setup();
  const requests: unknown[] = [];
  mockIPC((command, data) => {
    requests.push([command, data]);
  });
  render(<Panel initialSection="feature" />);
  const draft = () => screen.getByLabelText("Текст обращения") as HTMLTextAreaElement;
  expect(draft().value).toContain("Какую задачу я решаю");
  await user.clear(draft());
  await user.type(draft(), "Мой черновик");
  await user.click(button("Скопировать"));
  expect(await navigator.clipboard.readText()).toBe("Мой черновик");
  expect(requests).toEqual([]);
  await user.click(button("@swat1x"));
  expect(requests).toEqual([["open_feedback_contact", {}]]);
  await user.click(button("Сообщить об ошибке"));
  expect(draft().value).toContain("Шаги для повторения");
  expect(draft().value).not.toContain("Мой черновик");
  expect(screen.getByText(/отчёт об ошибке в Telegram/)).toBeTruthy();
  await user.click(button("@swat1x"));
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(["open_feedback_contact", {}]);
});

it("сохраняет выбранную тёмную палитру после переименования", () => {
  localStorage.setItem("terminal", JSON.stringify({ palette: "sheluno", fontSize: 17 }));
  const prefs = readSettings();
  expect(prefs).toMatchObject({ palette: "termium", fontSize: 17 });
  writeSettings(prefs);
  expect(JSON.parse(localStorage.getItem("terminal")!).palette).toBe("termium");
});

it("сохраняет старые параметры при обновлении и восстанавливает повреждённые поля отдельно", () => {
  localStorage.setItem("sidebar", "compact");
  localStorage.setItem(
    "terminal",
    JSON.stringify({
      fontSize: 18,
      cursor: "bar",
      blink: false,
      palette: "bad",
      scrollback: -20,
      extra: true,
    }),
  );
  expect(readSettings()).toEqual({
    ...defaults,
    compactSidebar: true,
    fontSize: 18,
    cursor: "bar",
    blink: false,
  });
  localStorage.setItem("terminal", "{");
  expect(readSettings()).toEqual({ ...defaults, compactSidebar: true });
});

it("применяет палитру и размер, при сбросе раздела сохраняет другие настройки", async () => {
  const user = userEvent.setup();
  render(<Panel />);
  expect(screen.getByText("Мой профиль")).toBeTruthy();
  await user.click(button("SFTP"));
  expect(readSettings().sftpLeft).toBe(false);
  await user.click(screen.getByRole("switch", { name: "Панель сервера слева" }));
  expect(readSettings().sftpLeft).toBe(true);
  await user.click(screen.getByRole("switch", { name: "Показывать скрытые файлы" }));
  await user.click(button("Терминал"));
  await user.click(button("Nord Light"));
  await user.click(button("Увеличить шрифт"));
  expect(readSettings()).toMatchObject({ palette: "nordLight", fontSize: 15, showHidden: false });
  const limit = screen.getByLabelText("Количество строк");
  await user.clear(limit);
  await user.type(limit, "40000");
  expect(readSettings().scrollback).toBe(5000);
  await user.keyboard("{Enter}");
  expect(readSettings().scrollback).toBe(40000);
  await user.click(button("Сбросить настройки раздела"));
  expect(readSettings()).toEqual({ ...defaults, showHidden: false, sftpLeft: true });
});

it("сохраняет настройки сигнала, редактора и дубликатов только для SFTP", async () => {
  const user = userEvent.setup();
  render(<Panel initialSection="sftp" />);
  const sound = screen.getByRole("switch", { name: "Звук успешной передачи" });
  expect((sound as HTMLInputElement).checked).toBe(true);
  await user.click(sound);
  await user.selectOptions(screen.getByRole("combobox", { name: "Редактор" }), "code");
  expect(readSettings().duplicateStyle).toBe("parentheses");
  await user.selectOptions(screen.getByRole("combobox", { name: "Имена копий" }), "underscore");
  expect(screen.getByText(/Файл_2.txt/)).toBeTruthy();
  expect(readSettings()).toMatchObject({
    duplicateStyle: "underscore",
    transferSound: false,
    fileEditor: "code",
    bell: defaults.bell,
  });
  await user.click(button("Сбросить настройки раздела"));
  expect(readSettings()).toEqual(defaults);
});

it("проверяет конфликты сочетаний и сохраняет привязку по физической клавише", async () => {
  const user = userEvent.setup();
  render(<Panel initialSection="shortcuts" />);
  await user.click(button("Изменить сочетание — Поиск хостов и команд"));
  await user.keyboard("{Control>}n{/Control}");
  expect(screen.getByRole("alert").textContent).toContain("уже назначено");
  await user.keyboard("{Control>}{Shift>}l{/Shift}{/Control}");
  const shortcut = readSettings().quickShortcut;
  expect(shortcut).toBe("Ctrl+Shift+L");
  expect(
    shortcutMatches(
      new KeyboardEvent("keydown", { code: "KeyL", key: "Д", ctrlKey: true, shiftKey: true }),
      shortcut,
    ),
  ).toBe(true);
});

it("показывает масштаб и способы определения ОС, позволяет отключить автоматическую проверку", async () => {
  const user = userEvent.setup();
  render(<Panel initialSection="appearance" />);
  const scale = screen.getByLabelText("Размер интерфейса");
  expect(screen.getByRole("option", { selected: true }).textContent).toBe("Large · 115%");
  await user.selectOptions(scale, "Giant");
  expect(readSettings().uiSize).toBe("Giant");
  await user.click(button("Терминал"));
  expect(readSettings().detectOS).toBe(true);
  await user.click(screen.getByText("Как определяется система"));
  expect(screen.getByText("cat /etc/os-release || cat /usr/lib/os-release || uname -s")).toBeTruthy();
  expect(screen.getByText(/Get-CimInstance/)).toBeTruthy();
  await user.click(screen.getByRole("switch", { name: "Определять ОС сервера" }));
  expect(readSettings().detectOS).toBe(false);
  expect(readSettings().postQuantum).toBe(false);
  await user.click(screen.getByRole("switch", { name: "Требовать постквантовый обмен ключами" }));
  expect(readSettings().postQuantum).toBe(true);
});

it("не принимает многострочные шаблоны и сохраняет пользовательские команды при сбросе", async () => {
  const user = userEvent.setup();
  render(<Panel initialSection="terminal" />);
  await user.click(screen.getByRole("switch", { name: "Автодополнение из шаблонов" }));
  const input = screen.getByLabelText("Новый шаблон команды");
  await user.click(input);
  await user.paste("first\nsecond");
  expect((button("Добавить") as HTMLButtonElement).disabled).toBe(true);
  await user.type(input, "git status");
  await user.click(button("Добавить"));
  await user.click(button("Сбросить настройки раздела"));
  expect(readSettings()).toMatchObject({ snippets: ["git status"], snippetSuggestions: false });
});

it("подсвечивает слова и адреса с учётом ширины символов, снимает оформление после отключения", () => {
  const text = "猫 ERROR 192.0.2.1";
  const line = {
    length: text.length + 1,
    translateToString: () => text,
    getCell: (column: number) => ({
      getWidth: () => (column === 0 ? 2 : 1),
      getChars: () => text[column ? column - 1 : 0],
    }),
  };
  const dispose = vi.fn();
  const listen = () => ({ dispose: vi.fn() });
  const terminal = {
    rows: 1,
    onWriteParsed: listen,
    onScroll: listen,
    onResize: listen,
    buffer: {
      onBufferChange: listen,
      active: { type: "normal", viewportY: 0, getLine: () => line, baseY: 0, cursorY: 0 },
    },
    registerMarker: () => ({ dispose }),
    registerDecoration: vi.fn(),
  };
  const stop = highlightViewport(terminal as unknown as Terminal, defaults);
  const color = (id: string) =>
    ruleInk(
      defaults.highlightRules.find((r) => r.id === id)!,
      defaults.palette,
      palettes.termium,
    );
  expect(terminal.registerDecoration).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ x: 3, width: 5, foregroundColor: color("error") }),
  );
  expect(terminal.registerDecoration).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ x: 9, width: 9, foregroundColor: color("ipv4") }),
  );
  stop();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it("импортирует только отмеченные команды, пропуская дубликаты и недопустимые строки", async () => {
  const user = userEvent.setup();
  writeSettings({ ...defaults, snippetSuggestions: true, snippets: ["pwd"] });
  render(<Panel initialSection="terminal" />);
  await user.click(screen.getByText("Импорт истории команд"));
  const file = new File(
    ["#12345678\npwd\ngit status\ngit status\n: 12345678:0;ls -l\ninvalid\x1b\n"],
    "sample.txt",
  );
  await user.upload(screen.getByLabelText("Файл истории команд"), file);
  const item = await screen.findByRole("checkbox", { name: "git status" });
  expect(screen.getAllByRole("checkbox")).toHaveLength(2);
  expect(screen.queryAllByRole("checkbox", { checked: true })).toHaveLength(0);
  expect((button("Добавить выбранные") as HTMLButtonElement).disabled).toBe(true);
  await user.click(item);
  expect(readSettings().snippets).toEqual(["pwd"]);
  await user.click(button("Добавить выбранные"));
  expect(readSettings().snippets).toEqual(["pwd", "git status"]);
  expect(localStorage.getItem("terminal")).not.toContain("ls -l");
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it("очищает просмотр при отмене и отклоняет слишком большие файлы", async () => {
  const user = userEvent.setup();
  writeSettings({ ...defaults, snippetSuggestions: true });
  render(<Panel initialSection="terminal" />);
  await user.click(screen.getByText("Импорт истории команд"));
  const input = screen.getByLabelText("Файл истории команд");
  await user.upload(input, new File(["example"], "synthetic.txt"));
  await user.click(await screen.findByRole("checkbox", { name: "example" }));
  await user.click(button("Отмена"));
  expect(screen.queryByText("example")).toBeNull();
  await user.upload(input, new File(["x\n".repeat(5001)], "long.txt"));
  expect(await screen.findByText("В файле больше 5 000 строк.")).toBeTruthy();
  await user.upload(input, new File([new Uint8Array(1024 * 1024 + 1)], "large.txt"));
  expect(screen.getByText("Размер файла превышает 1 МиБ.")).toBeTruthy();
  expect(readSettings().snippets).toEqual([]);
});

it("переносит старые настройки мыши и запоминает явно выбранный режим управления", async () => {
  expect(readSettings().terminalControls).toBe("adapted");
  for (const old of [
    { copyOnSelect: true },
    { rightClickPaste: true },
    { copyOnSelect: true, rightClickPaste: true },
  ]) {
    localStorage.setItem("terminal", JSON.stringify(old));
    expect(readSettings().terminalControls).toBe("classic");
  }
  localStorage.setItem("terminal", JSON.stringify({ terminalControls: "unknown", copyOnSelect: true }));
  expect(readSettings().terminalControls).toBe("adapted");
  const user = userEvent.setup();
  render(<Panel initialSection="terminal" />);
  expect(button("Адаптированное").getAttribute("aria-pressed")).toBe("true");
  await user.click(button("Классическое"));
  expect(readSettings().terminalControls).toBe("classic");
  expect(screen.queryByRole("switch", { name: "Выделять слово правой кнопкой мыши" })).toBeNull();
  await user.click(button("Адаптированное"));
  expect(readSettings().terminalControls).toBe("adapted");
  expect(screen.getByRole("switch", { name: "Выделять слово правой кнопкой мыши" })).toBeTruthy();
  await user.click(button("Горячие клавиши"));
  await user.click(button("Изменить сочетание — Поиск хостов и команд"));
  await user.keyboard("{Control>}{Shift>}c{/Shift}{/Control}");
  expect(screen.getByRole("alert").textContent).toContain("редактирования");
});
