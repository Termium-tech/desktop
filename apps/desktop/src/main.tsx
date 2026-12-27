import { createRoot } from "react-dom/client";
import { App } from "./App";
import { start, locale } from "./i18n";
import { invoke, isTauri } from "./bridge";
import "@fontsource-variable/onest";
import "@fontsource/jetbrains-mono/400.css";
import "./style.css";
const root = createRoot(document.getElementById("root")!);
const os = (window as Window & { __TERMIUM_LANGUAGES__?: string[] }).__TERMIUM_LANGUAGES__;
void start(() => {
  if (isTauri()) void invoke("set_dialog_language", { language: locale() }).catch(() => {});
  root.render(<App />);
}, os);
