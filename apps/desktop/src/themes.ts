import { tr } from "./i18n";
import type { CSSProperties } from "react";
import type { Settings } from "./model";

function colors(
  name: string,
  background: string,
  foreground: string,
  selectionBackground: string,
  red: string,
  green: string,
  yellow: string,
  blue: string,
  magenta: string,
  cyan: string,
) {
  // Use darker variants on light backgrounds to retain contrast.
  const target = parseInt(background.slice(1, 3), 16) > 160 ? 0 : 255;
  const bright = (hex: string) =>
    hex.replace(/[\da-f]{2}/gi, (pair) =>
      Math.round(parseInt(pair, 16) * 0.72 + target * 0.28)
        .toString(16)
        .padStart(2, "0"),
    );
  return {
    get name() {
      return tr(name);
    },
    background,
    foreground,
    selectionBackground,
    cursor: green,
    cursorAccent: background,
    black: selectionBackground,
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    white: foreground,
    brightBlack: bright(selectionBackground),
    brightRed: bright(red),
    brightGreen: bright(green),
    brightYellow: bright(yellow),
    brightBlue: bright(blue),
    brightMagenta: bright(magenta),
    brightCyan: bright(cyan),
    brightWhite: bright(foreground),
  };
}

export const palettes = {
  termium: {
    name: "termium Dark",
    background: "#191a1b",
    foreground: "#ededeb",
    cursor: "#84e3c2",
    selectionBackground: "#435955",
    black: "#28292b",
    red: "#f77f87",
    green: "#73dca7",
    yellow: "#f1cb85",
    blue: "#88b4ff",
    magenta: "#cf96f0",
    cyan: "#75d9e8",
    white: "#e4ecee",
  },
  paper: {
    name: "termium Light",
    background: "#f8f6f1",
    foreground: "#252732",
    cursor: "#184cb0",
    selectionBackground: "#c8ddfd",
    black: "#1d1e27",
    red: "#b0293a",
    green: "#136340",
    yellow: "#8a5100",
    blue: "#154eac",
    magenta: "#923580",
    cyan: "#046f78",
    white: "#666874",
    brightBlack: "#585863",
    brightRed: "#c22c33",
    brightGreen: "#167648",
    brightYellow: "#915f0a",
    brightBlue: "#0764ba",
    brightMagenta: "#7f3795",
    brightCyan: "#047b85",
    brightWhite: "#575a66",
    cursorAccent: "#fff",
  },
  flexokiDark: colors(
    "Flexoki Dark",
    "#100f0f",
    "#cecdc3",
    "#403e3c",
    "#d14d41",
    "#879a39",
    "#d0a215",
    "#4385be",
    "#ce5d97",
    "#3aa99f",
  ),
  flexokiLight: colors(
    "Flexoki Light",
    "#fffcf0",
    "#100f0f",
    "#e6e4d9",
    "#af3029",
    "#66800b",
    "#ad8301",
    "#205ea6",
    "#a02f6f",
    "#24837b",
  ),
  wave: colors(
    "Kanagawa Wave",
    "#1f1f28",
    "#dcd7ba",
    "#2d4f67",
    "#c34043",
    "#76946a",
    "#c0a36e",
    "#7e9cd8",
    "#957fb8",
    "#6a9589",
  ),
  dragon: colors(
    "Kanagawa Dragon",
    "#181616",
    "#c5c9c5",
    "#393836",
    "#c4746e",
    "#8a9a7b",
    "#c4b28a",
    "#8ba4b0",
    "#a292a3",
    "#8ea4a2",
  ),
  lotus: colors(
    "Kanagawa Lotus",
    "#f2ecbc",
    "#545464",
    "#c9cbd1",
    "#c84053",
    "#6f894e",
    "#77713f",
    "#4d699b",
    "#b35b79",
    "#597b75",
  ),
  blue: colors(
    "Hacker Blue",
    "#040b18",
    "#29c7ff",
    "#10466e",
    "#fe7999",
    "#6ce9ff",
    "#aeebff",
    "#209eff",
    "#78abff",
    "#00ccff",
  ),
  green: colors(
    "Hacker Green",
    "#031000",
    "#31e848",
    "#274a2f",
    "#ff9d87",
    "#14ff46",
    "#b9fa85",
    "#86f8a9",
    "#bcffb6",
    "#78f8c5",
  ),
  red: colors(
    "Hacker Red",
    "#230307",
    "#ff675e",
    "#702a38",
    "#ff5b50",
    "#ff998c",
    "#ffc89e",
    "#ff786e",
    "#ff819f",
    "#ffb8ad",
  ),
  everforestDark: colors(
    "Everforest Dark",
    "#272e33",
    "#d3c6aa",
    "#4f5b58",
    "#e67e80",
    "#a7c080",
    "#dbbc7f",
    "#7fbbb3",
    "#d699b6",
    "#83c092",
  ),
  everforestLight: colors(
    "Everforest Light",
    "#fdf6e3",
    "#5c6a72",
    "#e6e2cc",
    "#f85552",
    "#8da101",
    "#b68a18",
    "#3a94c5",
    "#df69ba",
    "#35a77c",
  ),
  cobalt: colors(
    "Кобальт",
    "#132738",
    "#ffffff",
    "#285577",
    "#ff7d72",
    "#3ad900",
    "#ffcc00",
    "#48aaff",
    "#ff9dff",
    "#80eaff",
  ),
  dawn: colors(
    "Рассвет",
    "#fff4ea",
    "#422f36",
    "#ead2d4",
    "#bc2b42",
    "#27733a",
    "#84520b",
    "#384f9e",
    "#8d368b",
    "#066d76",
  ),
  sakura: colors(
    "Сакура",
    "#2e1828",
    "#ffe4ee",
    "#59374c",
    "#ff8ba5",
    "#b4e29e",
    "#ffd889",
    "#89bcff",
    "#ef9fe3",
    "#88ddeb",
  ),
  nordDark: colors(
    "Nord Dark",
    "#2e3440",
    "#eceff4",
    "#434c5e",
    "#e38e96",
    "#a3be8c",
    "#ebcb8b",
    "#81a1c1",
    "#c89ac1",
    "#88c0d0",
  ),
  nordLight: colors(
    "Nord Light",
    "#eceff4",
    "#2e3440",
    "#c1cde0",
    "#a42c3a",
    "#456925",
    "#8e5b10",
    "#37577b",
    "#763e69",
    "#246177",
  ),
  carbon: {
    get name() {
      return tr("Уголь");
    },
    background: "#111215",
    foreground: "#edeae3",
    cursor: "#ffbf5b",
    selectionBackground: "#514637",
    black: "#363637",
    red: "#ff8c77",
    green: "#c5e083",
    yellow: "#ffca6c",
    blue: "#96c1eb",
    magenta: "#f1a4c6",
    cyan: "#76e0d6",
    white: "#faf6f0",
  },
  forest: {
    get name() {
      return tr("Тайга");
    },
    background: "#0d2421",
    foreground: "#cef4ea",
    cursor: "#b1efd8",
    selectionBackground: "#26534b",
    black: "#294d47",
    red: "#ff9087",
    green: "#97e097",
    yellow: "#ecda7d",
    blue: "#8eb2e5",
    magenta: "#dba9f1",
    cyan: "#4be3cd",
    white: "#edfcf7",
  },
  amber: colors(
    "Янтарь",
    "#181000",
    "#ffbd4a",
    "#613d15",
    "#fe755d",
    "#ffaf38",
    "#ffda7c",
    "#ffc283",
    "#f6a17f",
    "#ffe6b4",
  ),
  darkSea: colors(
    "Глубина",
    "#002b36",
    "#c8d8d8",
    "#164755",
    "#ff7272",
    "#acba36",
    "#dab448",
    "#4ea8e6",
    "#df81cb",
    "#47c2b9",
  ),
  sand: colors(
    "Песок",
    "#fdf6e3",
    "#41565b",
    "#dbd6bc",
    "#b32b2b",
    "#586e00",
    "#926400",
    "#196fae",
    "#96325a",
    "#19746d",
  ),
  lilac: colors(
    "Сирень",
    "#201d36",
    "#ede0ff",
    "#4e406b",
    "#f97d93",
    "#8ce1bc",
    "#f6d279",
    "#89aaff",
    "#d9a3ff",
    "#7edcff",
  ),
  linen: colors(
    "Лён",
    "#edf3e6",
    "#313933",
    "#c5d6b7",
    "#ad3426",
    "#375d27",
    "#8a5300",
    "#2b557d",
    "#8b3c70",
    "#076c64",
  ),
};

export const terminalFields = {
  get background() {
    return tr("Фон");
  },
  get foreground() {
    return tr("Текст");
  },
  get cursor() {
    return tr("Курсор");
  },
  get cursorAccent() {
    return tr("Текст под курсором");
  },
  get selectionBackground() {
    return tr("Выделение");
  },
  get black() {
    return tr("Чёрный");
  },
  get red() {
    return tr("Красный");
  },
  get green() {
    return tr("Зелёный");
  },
  get yellow() {
    return tr("Жёлтый");
  },
  get blue() {
    return tr("Синий");
  },
  get magenta() {
    return tr("Пурпурный");
  },
  get cyan() {
    return tr("Голубой");
  },
  get white() {
    return tr("Белый");
  },
  get brightBlack() {
    return tr("Яркий чёрный");
  },
  get brightRed() {
    return tr("Яркий красный");
  },
  get brightGreen() {
    return tr("Яркий зелёный");
  },
  get brightYellow() {
    return tr("Яркий жёлтый");
  },
  get brightBlue() {
    return tr("Яркий синий");
  },
  get brightMagenta() {
    return tr("Яркий пурпурный");
  },
  get brightCyan() {
    return tr("Яркий голубой");
  },
  get brightWhite() {
    return tr("Яркий белый");
  },
};
export const appFields = {
  get bg() {
    return tr("Основной фон");
  },
  get panel() {
    return tr("Боковая панель");
  },
  get card() {
    return tr("Блоки");
  },
  get accent() {
    return tr("Акцент");
  },
  get text() {
    return tr("Текст");
  },
  get muted() {
    return tr("Подписи");
  },
};
export type Named = { id: string; name: string };
export type PaletteId = keyof typeof palettes | `user-${string}`;
export type AppId = keyof typeof appThemes | `user-${string}`;
export type CustomPalette = Named & Record<keyof typeof terminalFields, string>;
export type AppTheme = Named & Record<keyof typeof appFields, string> & { palette: PaletteId };
export type Palette = (typeof palettes)[keyof typeof palettes] | CustomPalette;
export const appThemes = {
  midnight: {
    id: "midnight",
    get name() {
      return tr("Полночь");
    },
    bg: "#202020",
    panel: "#171717",
    card: "#2a2a2a",
    accent: "#91e1c4",
    text: "#f4f4f4",
    muted: "#a9a9a9",
    palette: "termium",
  },
  graphite: {
    id: "graphite",
    get name() {
      return tr("Графит");
    },
    bg: "#202226",
    panel: "#16181b",
    card: "#292d31",
    accent: "#a9cefe",
    text: "#f4f5f6",
    muted: "#acb2bb",
    palette: "nordDark",
  },
  pine: {
    id: "pine",
    get name() {
      return tr("Хвоя");
    },
    bg: "#1b2523",
    panel: "#131b1a",
    card: "#24312e",
    accent: "#97e5c4",
    text: "#f1f6f3",
    muted: "#abbeb7",
    palette: "everforestDark",
  },
} as const;

export const isHex = (value: unknown): value is string =>
  typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
export const validName = (value: unknown): value is string =>
  typeof value === "string" &&
  !!value.trim() &&
  value.length <= 48 &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
export const userId = (): `user-${string}` =>
  ("user-" +
    Array.from(crypto.getRandomValues(new Uint8Array(12)), (n) => n.toString(16).padStart(2, "0")).join(
      "",
    )) as `user-${string}`;
export const isUserId = (id: unknown): id is `user-${string}` =>
  typeof id === "string" && /^user-[a-f0-9]{24}$/.test(id);
export const maxThemes = 24;

export function appTheme(s: Pick<Settings, "theme" | "appThemes">): AppTheme {
  return Object.hasOwn(appThemes, s.theme)
    ? appThemes[s.theme as keyof typeof appThemes]
    : (s.appThemes.find((t) => t.id === s.theme) ?? appThemes.midnight);
}

export function terminalPalette(s: Pick<Settings, "palette" | "customPalettes">): Palette {
  return Object.hasOwn(palettes, s.palette)
    ? palettes[s.palette as keyof typeof palettes]
    : (s.customPalettes.find((p) => p.id === s.palette) ?? palettes.termium);
}

export function customColors(p: Palette) {
  const base = colors(
    p.name,
    p.background,
    p.foreground,
    p.selectionBackground,
    p.red,
    p.green,
    p.yellow,
    p.blue,
    p.magenta,
    p.cyan,
  );
  const c = { ...base, ...p };
  // Some shipped palettes only set their base ANSI colours or use short hex.
  return Object.fromEntries(
    Object.keys(terminalFields).map((k) => {
      const hex = c[k as keyof typeof terminalFields];
      return [k, hex.length === 4 ? hex.replace(/[\da-f]/gi, "$&$&") : hex];
    }),
  ) as Record<keyof typeof terminalFields, string>;
}

export function themeStyle(t: AppTheme): CSSProperties {
  return {
    "--bg": t.bg,
    "--panel": t.panel,
    "--card": t.card,
    "--text": t.text,
    "--muted": t.muted,
    "--accent": t.accent,
    "--float": "color-mix(in srgb, var(--card), var(--text) 5%)",
    "--subtle": "color-mix(in srgb, var(--muted), var(--bg) 15%)",
    "--line": "color-mix(in srgb, var(--text) 11%, transparent)",
    "--stroke": "color-mix(in srgb, var(--text) 17%, transparent)",
    "--hover": "color-mix(in srgb, var(--text) 6%, transparent)",
    "--selected": "color-mix(in srgb, var(--text) 11%, transparent)",
  } as CSSProperties;
}
export function availablePalette(id: unknown, custom: CustomPalette[]): id is PaletteId {
  return typeof id === "string" && (Object.hasOwn(palettes, id) || custom.some((p) => p.id === id));
}

function loadThemes<T extends Named>(
  raw: unknown,
  fields: Record<string, string>,
  read: (item: Record<string, unknown>) => T,
) {
  const themes: T[] = [];
  if (Array.isArray(raw))
    for (const item of raw.slice(0, maxThemes)) {
      if (
        !item ||
        typeof item !== "object" ||
        !isUserId(item.id) ||
        !validName(item.name) ||
        themes.some((t) => t.id === item.id) ||
        !Object.keys(fields).every((k) => isHex(item[k]))
      )
        continue;
      const values = Object.fromEntries(["id", "name", ...Object.keys(fields)].map((k) => [k, item[k]]));
      themes.push(read({ ...values, palette: item.palette }));
    }
  return themes;
}
export function readThemes(raw: Record<string, unknown>) {
  const customPalettes = loadThemes(
    raw.customPalettes,
    terminalFields,
    ({ palette: _, ...colors }) => colors as CustomPalette,
  );
  const custom = loadThemes(
    raw.appThemes,
    appFields,
    (item) =>
      ({
        ...item,
        palette: availablePalette(item.palette, customPalettes) ? item.palette : "termium",
      }) as AppTheme,
  );
  const theme =
    typeof raw.theme === "string" &&
    (Object.hasOwn(appThemes, raw.theme) || custom.some((t) => t.id === raw.theme))
      ? (raw.theme as AppId)
      : "midnight";
  const palette = availablePalette(raw.palette, customPalettes)
    ? raw.palette
    : appTheme({ theme, appThemes: custom }).palette;
  return { customPalettes, appThemes: custom, theme, palette };
}
