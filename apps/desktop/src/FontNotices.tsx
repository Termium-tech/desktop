import { tr } from "./i18n";
import font0 from "../node_modules/@fontsource/source-code-pro/LICENSE?raw";
import font1 from "../node_modules/@fontsource/fira-mono/LICENSE?raw";
import font2 from "../node_modules/@fontsource/anonymous-pro/LICENSE?raw";
import font3 from "../node_modules/@fontsource/ubuntu-mono/LICENSE?raw";
import font4 from "../node_modules/@fontsource/inconsolata/LICENSE?raw";
import font5 from "../node_modules/@fontsource/cascadia-mono/LICENSE?raw";
import font6 from "../node_modules/@fontsource/ibm-plex-mono/LICENSE?raw";
import font7 from "../node_modules/@fontsource/roboto-mono/LICENSE?raw";
import font8 from "../node_modules/@fontsource/pt-mono/LICENSE?raw";
import font9 from "../node_modules/@fontsource/jetbrains-mono/LICENSE?raw";
import dejavu from "./fonts/DejaVu.LICENSE.txt?raw";
import droid from "./fonts/DroidSansMono.LICENSE.txt?raw";
import inconsolata from "./fonts/Inconsolata-g.LICENSE.txt?raw";
import re2js from "../node_modules/re2js/LICENSE?raw";
import ipaddr from "../node_modules/ipaddr.js/LICENSE?raw";

const notices = [
  ["Source Code Pro", font0],
  ["Fira Mono", font1],
  ["Anonymous Pro", font2],
  ["Ubuntu Mono", font3],
  ["Inconsolata", font4],
  ["Cascadia Mono", font5],
  ["IBM Plex Mono", font6],
  ["Roboto Mono", font7],
  ["PT Mono", font8],
  ["JetBrains Mono", font9],
  ["DejaVu Sans Mono", dejavu],
  ["Droid Sans Mono", "Digitized data copyright © 2007, Google Corporation.\n" + droid],
  [
    "Inconsolata-g",
    "Copyright 2006 Raph Levien. Modified by Leonardo Maffi, Feb 13 2009.\n" + inconsolata,
  ],
  ["RE2JS", re2js],
  ["ipaddr.js", ipaddr],
];
export function FontNotices() {
  return (
    <details className="font-notices">
      <summary>{tr("Лицензии шрифтов и библиотек")}</summary>
      {notices.map(([name, text]) => (
        <details key={name}>
          <summary>{name}</summary>
          <pre>{text}</pre>
        </details>
      ))}
    </details>
  );
}
