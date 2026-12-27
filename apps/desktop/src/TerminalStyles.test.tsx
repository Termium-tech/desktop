// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, within, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SettingsPage } from "./SettingsPage";
import { defaults, readSettings, writeSettings } from "./preferences";
import { makeMatcher } from "./terminalMatcher";
import { standardRules, makeRule, ruleInk } from "./highlightRules";
import { customColors, palettes, terminalPalette, userId } from "./themes";

const button = (name: string) => screen.getByRole("button", { name });
const field = (name: string) => screen.getByLabelText(name);
const fill = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const sw = (name: string) => screen.getByRole("switch", { name });
const save = () => fireEvent.click(button("Сохранить"));
const click = (name: string) => fireEvent.click(button(name));
const visible = () => readSettings().highlightRules;
const hits = (line: string) =>
  makeMatcher(readSettings())(line).map((range) => [range.id, line.slice(range.start, range.end)]);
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Panel({ initialSection = "terminal" }: { initialSection?: string }) {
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

it("переносит цвета из 0.9, включая отдельные IPv4, IPv6 и MAC", () => {
  const colors = {
    Error: "#f35d5d",
    Warning: "#ffcb00",
    OK: "#83d251",
    Info: "#2092f4",
    Debug: "#8886fe",
    "IP & MAC": "#d1519a",
  };
  localStorage.setItem("terminal", JSON.stringify({ keywordColors: colors, highlight: false }));
  expect(readSettings().highlight).toBe(true);
  localStorage.setItem(
    "terminal",
    JSON.stringify({
      keywordColors: { ...colors, "IP & MAC": "#accdef", Warning: "#aec625" },
      highlight: false,
      palette: "paper",
    }),
  );
  const s = readSettings();
  expect(s.highlight).toBe(false);
  expect(s.highlightRules.filter((r) => r.colors.paper === "#accdef").map((r) => r.id)).toEqual([
    "ipv4",
    "ipv6",
    "mac",
  ]);
  expect(s.highlightRules[1]?.colors.paper).toEqual("#aec625");
  writeSettings(s);
  expect(readSettings()).toEqual(s);
});
it("восстанавливает испорченные правила отдельно, не загружает лишние поля темы", () => {
  const id = userId();
  const key = userId();
  const custom = { ...customColors(palettes.termium), id, name: "Личный", html: "extra" };
  const rule = makeRule(key, "Метрика", "regex", "\\d+ ms");
  const [error] = standardRules();
  const broken = [
    { ...error, kind: "regex", pattern: "evil" },
    { ...rule, pattern: "[" },
    rule,
    rule,
    { id: "__proto__" },
  ];
  localStorage.setItem(
    "terminal",
    JSON.stringify({
      highlightRules: broken,
      customPalettes: [{ ...custom, id: userId(), red: "orange" }, custom],
      palette: id,
      theme: "__proto__",
    }),
  );
  const s = readSettings();
  expect(s.customPalettes).toEqual([{ id, name: "Личный", ...customColors(palettes.termium) }]);
  expect(s.palette).toBe(id);
  expect(s.theme).toBe("midnight");
  expect(s.highlightRules).toEqual([rule, ...standardRules()]);
  expect(hits("100 ms ERROR")).toEqual([
    [key, "100 ms"],
    ["error", "ERROR"],
  ]);
});
it("редактирует отдельные слова, выключает строки и все правила без потери настроек", () => {
  render(<Panel />);
  click("Изменить — Error");
  click("denied");
  expect(button("denied").getAttribute("aria-pressed")).toBe("false");
  save();
  expect(hits("error DENIED")).toEqual([["error", "error"]]);
  fireEvent.click(sw("Подсвечивать IPv4"));
  expect(hits("192.0.2.1 ::1")).toEqual([["ipv6", "::1"]]);
  fireEvent.click(sw("Подсветка ключевых слов"));
  expect(hits("ERROR ::1")).toEqual([]);
  fireEvent.click(sw("Подсветка ключевых слов"));
  expect(hits("denied 192.0.2.1 ERROR")).toEqual([["error", "ERROR"]]);
  click("Изменить — Error");
  click("По умолчанию");
  save();
  expect(hits("denied")).toEqual([["error", "denied"]]);
});
it("новое правило проверяется в редакторе и получает приоритет до перемещения", () => {
  render(<Panel />);
  click("Новое правило");
  fill("Название", "Коды HTTP");
  click("Регулярное выражение");
  fill("Выражение RE2", "[");
  expect((button("Сохранить") as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("RE2");
  fill("Выражение RE2", "error [45][0-9]{2}");
  fill("Проверить правило", "ERROR 503 secret-test-sample");
  const sample = screen.getByRole("region", { name: "Предпросмотр правила" });
  expect(sample.querySelector("[data-match]")?.textContent).toBe("ERROR 503");
  save();
  const first = visible()[0]!;
  expect(first.name).toBe("Коды HTTP");
  expect(hits("ERROR 503")).toEqual([[first.id, "ERROR 503"]]);
  expect(localStorage.getItem("terminal")).not.toContain("secret-test-sample");
  click("Ниже — Коды HTTP");
  expect(hits("ERROR 503")).toEqual([["error", "ERROR"]]);
  click("Выше — Коды HTTP");
  expect(visible()[0]).toEqual(first);
  click("Изменить — Коды HTTP");
  click("Удалить правило");
  click("Оставить");
  fireEvent.click(sw("Учитывать регистр"));
  save();
  expect(hits("ERROR 503")).toEqual([["error", "ERROR"]]);
  click("Изменить — Коды HTTP");
  click("Удалить правило");
  click("Удалить");
  expect(readSettings()).toEqual(defaults);
});
it("запоминает строки и исключения, сохраняет пользовательское правило при сбросе раздела", () => {
  render(<Panel />);
  click("Новое правило");
  fill("Слова и фразы", "Проверено\nPROD\nDEV\nC++");
  click("DEV");
  save();
  const first = visible()[0]!;
  expect(first.name).toBe("Проверено");
  expect(hits("DEV c++ prod")).toEqual([
    [first.id, "c++"],
    [first.id, "prod"],
  ]);
  click("Увеличить шрифт");
  click("Сбросить настройки раздела");
  expect(visible()[0]).toEqual(first);
  expect(readSettings().fontSize).toBe(defaults.fontSize);
});
it("показывает последствия сброса и оставляет свои правила выключенными", () => {
  render(<Panel />);
  click("Новое правило");
  fill("Слова и фразы", "Сбой");
  save();
  click("Ниже — Error");
  fireEvent.click(sw("Подсвечивать IPv4"));
  click("Сбросить правила");
  click("Отмена");
  expect(visible()[0]?.name).toBe("Сбой");
  click("Сбросить правила");
  click("Сбросить");
  expect(visible().slice(0, 8)).toEqual(standardRules());
  expect(visible().at(-1)).toMatchObject({ name: "Сбой", enabled: false });
  expect(hits("Сбой 10.1.1.1")).toEqual([["ipv4", "10.1.1.1"]]);
});

it("задаёт цвет для каждой палитры и сбрасывает только текущую", () => {
  render(<Panel />);
  click("Цвет — IPv6");
  fill("Цвет HEX", "#xx1111");
  expect((button("Применить") as HTMLButtonElement).disabled).toBe(true);
  fill("Цвет HEX", "DC6858");
  click("Применить");
  click("Nord Light");
  click("Цвет — IPv6");
  fill("Цвет HEX", "#993366");
  click("Применить");
  expect(visible().find((r) => r.id === "ipv6")?.colors).toEqual({
    termium: "#dc6858",
    nordLight: "#993366",
  });
  click("Сбросить цвета");
  const rule = visible().find((r) => r.id === "ipv6")!;
  expect(rule.colors).toEqual({ termium: "#dc6858" });
  expect(ruleInk(rule, "nordLight", palettes.nordLight)).not.toBe("#993366");
});
it("создаёт, редактирует и удаляет свою палитру с ANSI, сохраняя связь с темой приложения", () => {
  render(<Panel />);
  click("Создать тему");
  fill("Название темы", "Ночь");
  click("Цвет — Яркий красный");
  fill("Цвет HEX", "#cc440a");
  click("Применить");
  save();
  const palette = readSettings().palette;
  expect(terminalPalette(readSettings())).toMatchObject({ name: "Ночь", brightRed: "#cc440a" });
  click("Изменить тему терминала");
  fill("Название темы", "Сумерки");
  save();
  expect(readSettings().palette).toBe(palette);
  click("Тема");
  click("Создать тему");
  fill("Название темы", "Залив");
  save();
  expect(readSettings().appThemes[0]?.palette).toEqual(palette);
  click("Терминал");
  click("Nord Light");
  click("К теме «Залив»");
  expect(readSettings().palette).toEqual(palette);
  click("Цвет — IPv4");
  fill("Цвет HEX", "#fcc333");
  click("Применить");
  click("Изменить тему терминала");
  click("Удалить тему");
  click("Удалить");
  expect(readSettings()).toMatchObject({ customPalettes: [], palette: "termium" });
  expect(readSettings().appThemes[0]?.palette).toEqual("termium");
  expect(visible().find((r) => r.id === "ipv4")?.colors).toEqual({});
}, 10000);
it("наследует только палитру по умолчанию, сохраняет выбор и возвращает палитру общей темы", () => {
  render(<Panel initialSection="appearance" />);
  click("Хвоя");
  expect(readSettings().palette).toBe("everforestDark");
  click("Терминал");
  click("termium Light");
  click("Тема");
  click("Графит");
  expect(readSettings().palette).toBe("paper");
  click("Терминал");
  click("Сбросить настройки раздела");
  expect(readSettings().palette).toBe("nordDark");
  click("Тема");
  click("Создать тему");
  fill("Название темы", "Новая");
  click("Цвет — Акцент");
  fill("Цвет HEX", "#eabc88");
  click("Применить");
  click("termium Light");
  save();
  expect(readSettings().appThemes[0]?.accent).toEqual("#eabc88");
  expect(readSettings().palette).toBe("paper");
  click("Изменить тему");
  click("Удалить тему");
  click("Удалить");
  expect(readSettings().appThemes).toEqual([]);
  expect(readSettings().theme).toBe("midnight");
});
it("показывает все шрифты из образца, выбирает начертание с клавиатуры", async () => {
  const user = userEvent.setup();
  render(<Panel />);
  click("Выбрать шрифт");
  const list = within(screen.getByRole("listbox", { name: "Шрифты" }));
  for (const name of [
    "Source Code Pro",
    "Source Code Pro Medium",
    "Fira Mono",
    "Fira Mono Medium",
    "Inconsolata-g",
    "Anonymous Pro",
    "Ubuntu Mono",
    "Droid Sans Mono",
    "DejaVu Sans Mono",
  ]) {
    expect(list.getByRole("option", { name })).toBeTruthy();
  }
  fill("Поиск шрифта", "fira");
  expect(list.getAllByRole("option")).toHaveLength(2);
  await user.keyboard("{ArrowDown}{Enter}");
  expect(readSettings().fontFamily).toBe("Fira Mono Medium");
  const preview = screen.getByRole("region", { name: "Предпросмотр терминала" });
  expect(preview.style.fontWeight).toBe("500");
  expect(preview.style.fontFamily).toContain("Fira Mono");
  click("Выбрать шрифт");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("listbox", { name: "Шрифты" })).toBeNull();
});
