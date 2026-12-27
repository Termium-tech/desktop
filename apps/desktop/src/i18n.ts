import { localization } from "../../../shared/i18n";

const catalogs = import.meta.glob<Record<string, string>>("./locales/*.json", { import: "default" });
export const { locale, setting, system, tr, start, setLanguage } = localization(async (lang) => {
  const load = catalogs["./locales/" + lang + ".json"];
  if (!load) throw Error("Missing translation " + lang);
  return load();
});

let value: ReturnType<typeof makeFormats> | undefined;
function makeFormats() {
  const id = locale();
  return {
    id,
    names: new Intl.Collator(id, { numeric: true, sensitivity: "base" }),
    collator: new Intl.Collator(id, { numeric: true }),
    date: new Intl.DateTimeFormat(id, { dateStyle: "short" }),
    time: new Intl.DateTimeFormat(id, { timeStyle: "short" }),
    files: new Intl.PluralRules(id),
  };
}
export function formats() {
  if (!value || value.id !== locale()) value = makeFormats();
  return value;
}

export function countFiles(count: number) {
  const form = formats().files.select(count);
  const amount = count.toLocaleString(locale());
  if (locale() === "ru")
    return amount + " " + (form === "one" ? "файл" : form === "few" ? "файла" : "файлов");
  if (locale() === "uk")
    return amount + " " + (form === "one" ? "файл" : form === "few" ? "файли" : "файлів");
  if (locale() === "pl")
    return amount + " " + (form === "one" ? "plik" : form === "few" ? "pliki" : "plików");
  if (locale() === "ar")
    return form === "two" ? "ملفان" : amount + " " + (form === "few" ? "ملفات" : "ملف");
  return form === "one" ? tr("{0} файл", amount) : tr("{0} файлов", amount);
}
