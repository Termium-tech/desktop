import { tr, locale } from "./i18n";
export type Host = {
  id: string;
  revision?: number[];
  label: string;
  host: string;
  username: string;
  port: number;
  keyPath: string | null;
  keyId?: string;
  hasSecret?: boolean;
  embeddedKey?: boolean;
  needsKeySelection?: boolean;
  favorite: boolean;
  group: string;
  tags?: string;
  backspace?: "" | "bs" | "del";
};

// Keep the device's optimistic edit token out of the portable Host structure.
export function nativeHost({ revision: _, ...profile }: Host) {
  return profile;
}

export const emptyHost: Host = {
  id: "",
  label: "",
  host: "",
  username: "",
  port: 22,
  keyPath: null,
  favorite: false,
  group: "",
};

export type ConnectionMode = "shell" | "files";

export type Session = {
  id: string;
  profile: Host | null;
  mode: ConnectionMode;
  title: string;
  // A finished process keeps its tab and scrollback until the user removes it.
  ended?: boolean;
  system?: string;
  fingerprint?: string;
  // The initiating tab is preferred if multiple terminals use this profile.
  pairedWith?: string;
};

export function sameLogin(a: Host, b: Host) {
  return (
    a.id === b.id &&
    a.port === b.port &&
    a.host.trim().toLowerCase() === b.host.trim().toLowerCase() &&
    a.username === b.username &&
    a.keyPath === b.keyPath &&
    a.keyId === b.keyId &&
    !!a.embeddedKey === !!b.embeddedKey
  );
}

export type Entry = {
  name: string;
  directory: boolean;
  size: number;
  modified: number | null;
};

export type Folder = { path: string; entries: Entry[] };
export type Settings = {
  theme: import("./themes").AppId;
  appThemes: import("./themes").AppTheme[];
  uiSize: "Small" | "Middle" | "Large" | "Giant";
  showHidden: boolean;
  sftpLeft: boolean;
  transferSound: boolean;
  duplicateStyle: "parentheses" | "underscore";
  fileEditor: "system" | "code" | "folder";
  logHistory: boolean;
  autoReconnect: boolean;
  detectOS: boolean;
  postQuantum: boolean;
  snippetSuggestions: boolean;
  snippets: string[];
  keepAlive: number;
  localShell: string;
  termType: "xterm-256color" | "xterm" | "vt100" | "screen-256color" | "linux";
  quickShortcut: string;
  localShortcut: string;
  hostShortcut: string;
  settingsShortcut: string;
  findShortcut: string;
  compactSidebar: boolean;
  confirmClose: boolean;
  fontFamily: import("./fonts").FontName;
  fontSize: number;
  lineHeight: number;
  palette: import("./themes").PaletteId;
  customPalettes: import("./themes").CustomPalette[];
  blink: boolean;
  cursor: "block" | "bar" | "underline";
  scrollback: number;
  scrollOnInput: boolean;
  terminalControls: "classic" | "adapted";
  rightClickSelectsWord: boolean;
  confirmPaste: boolean;
  altClickMovesCursor: boolean;
  bell: boolean;
  boldBright: boolean;
  macOptionIsMeta: boolean;
  highlight: boolean;
  highlightRules: import("./highlightRules").HighlightRule[];
  webgl: boolean;
};

export function endpoint(h: Host) {
  const name = h.host.includes(":") ? "[" + h.host + "]" : h.host;
  return (h.username ? h.username + "@" : "") + name + (h.port === 22 ? "" : ":" + h.port);
}

export function quickHost(raw: string): Host {
  const text = raw.trim().replace(/^ssh:\/\//i, "");
  const at = text.lastIndexOf("@");
  const username = at === -1 ? "" : text.slice(0, at);
  const target = text.slice(at + 1);
  const invalid = new Error(tr("Укажите адрес в формате user@host:port"));
  if (at === 0 || /[\s/\\?#]/.test(text) || /[:@]/.test(username)) throw invalid;
  const ipv6 = target.startsWith("[");
  const parts = ipv6
    ? /^\[([a-f\d:.]+)\](?::(\d+))?$/i.exec(target)
    : /^([^:[\]]+)(?::(\d+))?$/.exec(target);
  if (!parts?.[1] || (ipv6 && !parts[1].includes(":"))) throw invalid;
  const host = parts[1];
  const port = Number(parts[2] ?? "22");
  if (port < 1 || port > 65535) throw new Error(tr("Порт должен быть от 1 до 65535"));
  return { ...emptyHost, username, host, port };
}

export function cleanHost(profile: Host): Host {
  const { username, port } = profile;
  const host = profile.host.trim().replace(/^\[([^\]]+)\]$/, "$1");
  if (!host || /[\s@/\\]/.test(host))
    throw new Error(tr("Укажите IP-адрес или имя сервера без логина и порта"));
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(tr("Порт должен быть от 1 до 65535"));
  if (!username.trim() || /[:\r\n]/.test(username))
    throw new Error(tr("Укажите имя пользователя без пароля"));
  return {
    ...profile,
    host,
    username: username.trim(),
    group: profile.group.trim(),
    label: profile.label.trim() || host,
  };
}

export function remotePath(dir: string, child: string) {
  if (child === "..") {
    if (dir === "/") return "/";
    const p = dir.split("/").filter(Boolean);
    if (p.at(-1) === "." || p.at(-1) === "..") return dir + "/..";
    p.pop();
    return (dir.startsWith("/") ? "/" : "") + p.join("/") || ".";
  }
  if (!child || /[\/\0]/.test(child) || child === ".") throw new Error(tr("Неверное имя каталога"));
  return (dir === "/" ? "" : dir) + "/" + child;
}

export function sortFiles(entries: Entry[]) {
  return [...entries].sort(
    (a, b) =>
      Number(b.directory) - Number(a.directory) ||
      a.name.localeCompare(b.name, locale(), { numeric: true }),
  );
}

export function fileSize(bytes: number) {
  if (bytes < 1024) return tr("{0} Б", bytes.toLocaleString(locale()));
  const exponent = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)));
  return (
    (bytes / 1024 ** exponent).toLocaleString(locale(), { maximumFractionDigits: 1 }) +
    " " +
    [tr("Б"), tr("КБ"), tr("МБ"), tr("ГБ"), tr("ТБ")][exponent]
  );
}
