import { invoke as tauri } from "@tauri-apps/api/core";
import { tr } from "./i18n";
export { Channel, isTauri } from "@tauri-apps/api/core";

// Only templates emitted by the native layer are eligible. Never translate
// successful results (paths, file contents, terminal output or user data).
const operation = "Сервер отклонил запрос на {0}";
const backup = "{0}. Исходная версия на сервере: {1}";
const separator = ". Исходная версия на сервере: ";
const templates = [
  "Этот ключ уже есть в библиотеке под именем «{0}».",
  "Ошибка локального хранилища: {0}",
  "Ключ SSH-сервера изменился. Получен отпечаток {0}",
  "Не удалось установить SSH-соединение: {0}",
  "Не удалось открыть ключ SSH: {0}",
  "Сервер отклонил запрос на {0}",
  "Не удалось сохранить права файла: {0}",
  "Не удалось удалить папку. Проверьте, что она пуста и у вас есть права. {0}",
  "{0} — выберите обычные файлы. Папки и ссылки не копируются.",
].map((source) => {
  const [start = "", end = ""] = source.split("{0}");
  return { source, start, end };
});

function detailText(message: string): string {
  const match = tr(message);
  if (match !== message) return match;
  for (const { source, start, end } of templates) {
    if (
      !message.startsWith(start) ||
      !message.endsWith(end) ||
      message.length <= start.length + end.length
    )
      continue;
    const value = message.slice(start.length, message.length - end.length);
    return tr(source, source === operation ? tr(value) : value);
  }
  return message;
}

export function nativeError(message: string): string {
  const split = message.indexOf(separator);
  if (split < 0) return detailText(message);
  // SFTP adds a full stop before the backup path, even for complete sentences.
  const reason = detailText(message.slice(0, split)).replace(/[.。۔।]$/u, "");
  return tr(backup, reason, message.slice(split + separator.length));
}

// Batch summaries carry an unmodified file name before the native diagnostic.
export function transferError(entry: string): string {
  const marker = " — ";
  const split = entry.lastIndexOf(marker);
  if (split < 0) return nativeError(entry);
  const offset = split + marker.length;
  return entry.slice(0, offset) + nativeError(entry.slice(offset));
}

export const invoke: typeof tauri = async <T>(...args: Parameters<typeof tauri>): Promise<T> => {
  try {
    return await tauri<T>(...args);
  } catch (e) {
    throw typeof e === "string" ? nativeError(e) : e;
  }
};
