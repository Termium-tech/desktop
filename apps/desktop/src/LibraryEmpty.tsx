import { tr } from "./i18n";
import { Search } from "lucide-react";
import { views } from "./Chrome";
import type { VaultProps } from "./Vault";
import type { View } from "./hostSearch";
const descriptions = (): Record<View, [string, string]> => ({
  search: ["", ""],
  all: [tr("Хостов пока нет"), tr("Добавьте первый сервер или введите адрес в поиске.")],
  groups: [tr("Нет групп"), tr("Укажите группу при создании или изменении хоста.")],
  favorites: [tr("Нет избранных хостов"), tr("Откройте настройки хоста и отметьте его звёздочкой.")],
  keys: [tr("Нет ключей"), tr("Добавьте ключ в библиотеку.")],
  known: [
    tr("Нет сохранённых отпечатков"),
    tr("Здесь появятся отпечатки серверов, которые вы подтвердите при подключении."),
  ],
  history: [tr("Нет недавних подключений"), tr("История хранится до закрытия приложения.")],
});

export function LibraryEmpty({
  view,
  query,
  settings,
  navigate,
  create,
  prefs,
  clear,
}: VaultProps & { query: string; clear: () => void }) {
  const Icon = query ? Search : views[view];
  const disabled = view === "history" && !prefs.logHistory;
  const [title, hint] = query
    ? [tr("Ничего не найдено"), tr("Попробуйте другое название, адрес или тег.")]
    : disabled
      ? [tr("История выключена"), tr("Сохранение истории можно включить в настройках журнала.")]
      : descriptions()[view];
  const add = ["all", "groups"].includes(view);
  return (
    <div className="blank-library">
      <Icon />
      <h2>{title}</h2>
      <p>{hint}</p>
      <button
        className="secondary"
        onClick={() =>
          query ? clear() : disabled ? settings("logs") : add ? create() : navigate("all")
        }
      >
        {query
          ? tr("Очистить поиск")
          : disabled
            ? tr("Настройки")
            : add
              ? tr("Добавить хост")
              : tr("Все хосты")}
      </button>
    </div>
  );
}
