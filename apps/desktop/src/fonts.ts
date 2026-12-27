import { tr } from "./i18n";
const fallback = '"JetBrains Mono", "DejaVu Sans Mono", monospace';
export const fonts = {
  "JetBrains Mono": fallback,
  "Source Code Pro": '"Source Code Pro", ' + fallback,
  "Source Code Pro Medium": '"Source Code Pro", ' + fallback,
  "Fira Mono": '"Fira Mono", ' + fallback,
  "Fira Mono Medium": '"Fira Mono", ' + fallback,
  "Inconsolata-g": '"Inconsolata-g", ' + fallback,
  "Anonymous Pro": '"Anonymous Pro", ' + fallback,
  "Ubuntu Mono": '"Ubuntu Mono", ' + fallback,
  "Droid Sans Mono": '"Droid Sans Mono", ' + fallback,
  "DejaVu Sans Mono": '"DejaVu Sans Mono", "JetBrains Mono", monospace',
  "IBM Plex Mono": '"IBM Plex Mono", ' + fallback,
  "Cascadia Mono": '"Cascadia Mono", ' + fallback,
  Inconsolata: '"Inconsolata", ' + fallback,
  "Roboto Mono": '"Roboto Mono", ' + fallback,
  "PT Mono": '"PT Mono", ' + fallback,
  "Courier New": '"Courier New", Courier, monospace',
  system: "ui-monospace, Menlo, Consolas, monospace",
};
export type FontName = keyof typeof fonts;
export const fontName = (font: FontName) => (font === "system" ? tr("Системный моноширинный") : font);
export const fontStyle = (font: FontName) => ({
  fontFamily: fonts[font],
  fontWeight: font.endsWith(" Medium") || font === "Inconsolata-g" ? (500 as const) : (400 as const),
});

export async function loadFont(font: FontName, size: number) {
  const { fontWeight, fontFamily } = fontStyle(font);
  if (!document.fonts?.load) return;
  // Include Cyrillic and box drawing. xterm measures its grid once fonts have settled.
  await Promise.all(
    [fontWeight, 700].map((weight) =>
      document.fonts.load(weight + " " + size + "px " + fontFamily, "M0Жя└─ю"),
    ),
  ).catch(() => {});
}
