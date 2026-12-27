import { tr } from "./i18n";
import type { Settings } from "./model";
import { fonts } from "./fonts";
import { loadRules, standardRules, stockLegacyHighlights } from "./highlightRules";
import { readThemes } from "./themes";
export { fonts } from "./fonts";
export { palettes } from "./themes";

const mac = navigator.platform.startsWith("Mac");
const modifier = mac ? "⌘+" : "Ctrl+";
export const shortcuts = {
  get quickShortcut() {
    return tr("Поиск хостов и команд");
  },
  get localShortcut() {
    return tr("Локальный терминал");
  },
  get hostShortcut() {
    return tr("Новый хост в хранилище");
  },
  get settingsShortcut() {
    return tr("Настройки");
  },
  get findShortcut() {
    return tr("Поиск в терминале");
  },
};

export function shortcutFor(event: KeyboardEvent) {
  if (!(mac ? event.metaKey : event.ctrlKey) || event.altKey || (event.ctrlKey && event.metaKey))
    return "";
  const key =
    event.code === "Comma"
      ? ","
      : event.code === "Space" && event.shiftKey
        ? "Space"
        : /^Key[A-Z]$/.test(event.code)
          ? event.code.slice(3)
          : "";
  return key ? modifier + (event.shiftKey ? "Shift+" : "") + key : "";
}

export function shortcutMatches(event: KeyboardEvent, shortcut: string) {
  return !!shortcut && shortcutFor(event) === shortcut;
}

export const terminalControls = {
  get classic() {
    return tr("Классическое");
  },
  get adapted() {
    return tr("Адаптированное");
  },
};

// Use physical keys so Ctrl+C and Ctrl+V also work with a Cyrillic layout.
export function isTerminalControl(event: KeyboardEvent) {
  return (
    !event.isComposing &&
    !event.altKey &&
    event.ctrlKey !== event.metaKey &&
    (event.code === "KeyC" || event.code === "KeyV")
  );
}

export const defaults: Settings = {
  theme: "midnight",
  appThemes: [],
  uiSize: "Large",
  showHidden: true,
  sftpLeft: false,
  transferSound: true,
  duplicateStyle: "parentheses",
  fileEditor: "system",
  logHistory: true,
  autoReconnect: false,
  detectOS: true,
  postQuantum: false,
  snippetSuggestions: false,
  snippets: [],
  keepAlive: 30,
  localShell: "",
  termType: "xterm-256color",
  quickShortcut: modifier + "K",
  localShortcut: modifier + "Shift+T",
  hostShortcut: modifier + "N",
  settingsShortcut: modifier + ",",
  findShortcut: modifier + (mac ? "F" : "Shift+F"),
  compactSidebar: false,
  confirmClose: false,
  fontFamily: "JetBrains Mono",
  fontSize: 14,
  lineHeight: 1.21,
  palette: "termium",
  customPalettes: [],
  blink: true,
  cursor: "block",
  scrollback: 5000,
  scrollOnInput: true,
  terminalControls: "adapted",
  rightClickSelectsWord: mac,
  confirmPaste: true,
  altClickMovesCursor: true,
  bell: false,
  boldBright: true,
  macOptionIsMeta: false,
  highlight: true,
  highlightRules: standardRules(),
  webgl: true,
};

export const cursors = {
  get block() {
    return tr("Блок");
  },
  get bar() {
    return tr("Черта");
  },
  get underline() {
    return tr("Подчёркивание");
  },
};
export const sizes = Array.from({ length: 19 }, (_, i) => i + 10);
export const heights = [1, 1.1, 1.21, 1.3, 1.4, 1.5, 1.6];
export const termTypes = ["xterm-256color", "xterm", "vt100", "screen-256color", "linux"] as const;
export const uiSizes = ["Small", "Middle", "Large", "Giant"] as const;
export const uiScale = { Small: 0.9, Middle: 1, Large: 1.15, Giant: 1.3 };
export const snippetShortcut = modifier + "Shift+Space";

// Only explicitly authored, single-line text is eligible for insertion into a PTY.
export function validSnippet(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.length <= 256 &&
    !!text.trim() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)
  );
}

const choices: Partial<Record<keyof Settings, readonly unknown[]>> = {
  terminalControls: Object.keys(terminalControls),
  duplicateStyle: ["parentheses", "underscore"],
  fileEditor: ["system", "code", "folder"],
  termType: termTypes,
  uiSize: uiSizes,
  fontFamily: Object.keys(fonts),
  cursor: Object.keys(cursors),
  fontSize: sizes,
  lineHeight: heights,
};

export function validShell(path: string) {
  if (!path) return true;
  if (/[\r\n\0]/.test(path)) return false;
  return mac ? path.startsWith("/") : /^[A-Z]:[\\/].+\.exe$/i.test(path);
}

function validField(key: keyof Settings, value: unknown): boolean {
  if (key === "snippets") return Array.isArray(value) && value.length <= 32 && value.every(validSnippet);
  if (key === "localShell") return typeof value === "string" && validShell(value);
  if (key === "scrollback" || key === "keepAlive") {
    return (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= (key === "scrollback" ? 100000 : 3600)
    );
  }
  if (key in shortcuts)
    return (
      typeof value === "string" &&
      value.startsWith(modifier) &&
      /^(?:Shift\+)?[A-Z,]$/.test(value.slice(modifier.length))
    );
  return choices[key]?.includes(value) ?? typeof value === "boolean";
}

export function readSettings(): Settings {
  const result = { ...defaults };
  try {
    // Older versions kept the sidebar separately and only saved three terminal options.
    result.compactSidebar = localStorage.getItem("sidebar") === "compact";
    const saved = JSON.parse(localStorage.getItem("terminal") || "{}");
    if (saved && typeof saved === "object") {
      if (saved.palette === "sheluno" || saved.palette === "termuim") saved.palette = "termium";
      if (
        saved.terminalControls === undefined &&
        (saved.copyOnSelect === true || saved.rightClickPaste === true)
      )
        result.terminalControls = "classic";
      for (const key of Object.keys(defaults) as (keyof Settings)[]) {
        if (
          key === "theme" ||
          key === "palette" ||
          key === "appThemes" ||
          key === "customPalettes" ||
          key === "highlightRules"
        )
          continue;
        if (validField(key, saved[key])) Object.assign(result, { [key]: saved[key] });
      }
      Object.assign(result, readThemes(saved));
      if (stockLegacyHighlights(saved)) result.highlight = true;
      result.highlightRules = loadRules(saved, result.palette, result.customPalettes);
    }
  } catch {
    // Corrupt or inaccessible storage should not prevent launching termium.
  }
  return result;
}

export function writeSettings(settings: Settings): void {
  localStorage.setItem("terminal", JSON.stringify(settings));
  localStorage.setItem("sidebar", settings.compactSidebar ? "compact" : "full");
}
