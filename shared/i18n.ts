import languages from "./languages.json";

export { languages };
export type Language = keyof typeof languages;
export type Preference = Language | "auto";
type Catalog = Readonly<Record<string, string>>;
const key = "termium.language";
export const supported = (tag: string | null): tag is Language => !!tag && Object.hasOwn(languages, tag);

export function detectLanguage(preferred: readonly string[]): Language {
  for (const raw of preferred) {
    try {
      const tag = new Intl.Locale(raw.trim().replaceAll("_", "-"));
      if (tag.language === "zh") {
        const script = tag.maximize().script;
        return script === "Hant" ? "zh-TW" : "zh-CN";
      }
      if (tag.language === "pt") return "pt-BR";
      if (supported(tag.language)) return tag.language;
    } catch {
      /* Skip invalid OS locales such as C/POSIX. */
    }
  }
  return "en";
}

function preference(): Preference {
  try {
    const saved = localStorage.getItem(key);
    if (supported(saved)) return saved;
  } catch {
    /* The browser may have disabled local storage. */
  }
  return "auto";
}

export function localization(load: (id: Exclude<Language, "ru">) => Promise<Catalog>) {
  let current: Language = "ru";
  let choice: Preference = "auto";
  let manual: Language | undefined;
  let catalog: Catalog = {};
  let os: readonly string[] = [];
  let revision = 0;
  let refresh = () => {};
  const locale = () => current;
  const setting = () => choice;
  const system = () => detectLanguage([...os, ...(navigator.languages ?? []), navigator.language]);
  function tr(source: string, ...args: unknown[]) {
    const message = Object.hasOwn(catalog, source) ? catalog[source]! : source;
    if (!args.length) return message;
    return message.replace(/\{(\d+)\}/g, (token, index) =>
      Number(index) < args.length ? String(args[Number(index)]) : token,
    );
  }
  async function apply(next: Preference, save = false) {
    const token = ++revision;
    const requested = next === "auto" ? system() : next;
    let language = requested;
    let text: Catalog = {};
    try {
      if (language !== "ru") text = await load(language);
    } catch {
      // Keep a working session even if a cached build lost a language chunk.
      if (save || revision !== token) return false;
      language = "en";
      try {
        text = await load("en");
      } catch {
        language = "ru";
      }
    }
    if (token !== revision) return false;
    choice = next;
    current = language;
    catalog = text;
    if (save) {
      manual = undefined;
      try {
        if (next === "auto") localStorage.removeItem(key);
        else localStorage.setItem(key, next);
      } catch {
        /* The current session still uses the selected language. */
      }
    }
    document.documentElement.lang = current;
    document.documentElement.dir = ["ar", "fa", "ur"].includes(current) ? "rtl" : "ltr";
    refresh();
    return true;
  }
  async function start(
    render: () => void,
    systemLanguages: readonly string[] = [],
    hint?: string | null,
  ) {
    os = systemLanguages;
    manual = supported(hint ?? null) ? (hint as Language) : undefined;
    refresh = render;
    const change = () => {
      if (choice === "auto" && !manual) void apply("auto");
    };
    const storage = (event: StorageEvent) => {
      if (!manual && (event.key === key || event.key === null)) void apply(preference());
    };
    window.addEventListener("languagechange", change);
    window.addEventListener("storage", storage);
    await apply(manual ?? preference());
    return () => {
      window.removeEventListener("languagechange", change);
      window.removeEventListener("storage", storage);
    };
  }
  return { locale, setting, system, tr, start, setLanguage: (id: Preference) => apply(id, true) };
}
