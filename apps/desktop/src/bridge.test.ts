// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { invoke, nativeError, transferError } from "./bridge";
import { start, setLanguage, tr } from "./i18n";

let dispose: () => void;
beforeEach(async () => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  dispose = await start(vi.fn(), ["en-GB"]);
});
afterEach(() => {
  dispose();
  vi.unstubAllGlobals();
  clearMocks();
});

it("leaves session payloads, unrecognized errors and literal placeholder characters intact", async () => {
  const sentence = "Ошибка локального хранилища: {0} Мой сервер $&";
  mockIPC(() => sentence);
  expect(await invoke("read_file")).toBe(sentence);
  expect(nativeError("admin@node: " + sentence)).toBe("admin@node: " + sentence);
  expect(nativeError(sentence)).toBe("Local vault error: {0} Мой сервер $&");
  expect(nativeError("Этот ключ уже есть в библиотеке под именем «Тест».")).toContain('"Тест"');
  expect(transferError("Папка недоступна — файл — Папка недоступна")).toBe(
    "Папка недоступна — файл — Folder not available",
  );
});

it("localizes native failures including the original path of a file", async () => {
  const saved = "/srv/uploads/новая папка/file";
  const reason = "Файл на сервере изменился. Локальная версия сохранена, серверная не перезаписана.";
  const failure = reason + ". Исходная версия на сервере: " + saved;
  mockIPC(() => Promise.reject(failure));
  await expect(invoke("transfer")).rejects.toBe(
    "The file changed on the server. Your local copy was saved and the remote version is unchanged. Original version on the server: " +
      saved,
  );
  await setLanguage("ru");
  await expect(invoke("transfer")).rejects.toBe(reason + " Исходная версия на сервере: " + saved);
});

it("loads the requested language without interpreting user-provided data as a message key", async () => {
  await setLanguage("ja");
  const name = "Тест {0} $&";
  const source = "Этот ключ уже есть в библиотеке под именем «{0}».";
  const result = nativeError(source.replace("{0}", () => name));
  expect(result).toBe(tr(source, name));
  expect(result).toContain(name);
  expect(result).not.toContain("Этот ключ");
});
