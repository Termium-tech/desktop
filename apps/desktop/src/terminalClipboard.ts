import { tr } from "./i18n";
import { invoke, isTauri } from "./bridge";
import type { Terminal } from "@xterm/xterm";
import type { Settings } from "./model";
import type { ClipboardStatus } from "./TerminalControls";

type Read = { text?: string | null; after: string[] };

export function terminalClipboard({
  id,
  terminal,
  node,
  prefs,
  send,
  report,
  confirm,
}: {
  id: string;
  terminal: Terminal;
  node: HTMLElement;
  prefs: { current: Settings };
  send: (data: string) => void;
  report: (status: ClipboardStatus) => void;
  confirm: (text: string) => void;
}) {
  let live = true;
  const active = () => live && !!node.clientWidth && !document.querySelector("dialog[open]");
  let writing: Promise<void> | undefined;

  async function write(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      if (live) report({ text: tr("Скопировано") });
    } catch {
      if (!active()) return;
      // xterm implements a synchronous copy handler on its focused textarea.
      if (terminal.getSelection() === text && node.contains(document.activeElement)) {
        try {
          if (document.execCommand?.("copy")) {
            report({ text: tr("Скопировано") });
            return;
          }
        } catch {
          /* The embedding browser may disable this fallback. */
        }
      }
      report({ error: true, text: tr("Не удалось скопировать текст") });
    }
  }

  function copy(manual: boolean) {
    const text = terminal.hasSelection() ? terminal.getSelection() : "";
    if (!text) {
      if (manual) report({ text: tr("Сначала выделите текст") });
      return;
    }
    const job = (writing = write(text));
    void job.finally(() => {
      if (job === writing) writing = undefined;
    });
  }

  // xterm can consume mouse events. Listen during capture, even when the
  // drag ends outside the screen. Selection changes from search are ignored.
  function cancelSelection() {
    document.removeEventListener("mouseup", finishSelection, true);
  }
  function finishSelection(event: MouseEvent) {
    if (event.button !== 0) return;
    cancelSelection();
    if (active() && prefs.current.terminalControls === "classic") copy(false);
  }
  function beginSelection(event: MouseEvent) {
    if (event.button !== 0 || prefs.current.terminalControls !== "classic") return;
    if (
      event.target instanceof Element &&
      event.target.closest(".xterm-scrollable-element > .scrollbar")
    )
      return;
    if (terminal.modes.mouseTrackingMode !== "none" && !event.shiftKey && !event.altKey) return;
    document.addEventListener("mouseup", finishSelection, true);
  }

  // A clipboard read may finish after the next key (especially Enter).
  // Queue user input behind its read, never behind a confirmation dialog.
  const reads: Read[] = [];
  let inserting = false;
  function cancel() {
    cancelSelection();
    reads.length = 0;
  }
  function input(data: string) {
    if (!inserting && data === "\x03") cancel();
    const waiting = reads.at(-1);
    if (!inserting && waiting) waiting.after.push(data);
    else send(data);
  }
  function flush() {
    while (reads.length && reads[0]!.text !== undefined) {
      const { text, after } = reads.shift()!;
      if (
        !active() ||
        terminal.options.disableStdin ||
        (terminal.textarea && document.activeElement !== terminal.textarea)
      )
        return cancel();
      if (!text) {
        report(
          text === null
            ? { error: true, text: tr("Не удалось прочитать буфер. Попробуйте Shift+Insert.") }
            : { text: tr("В буфере обмена нет текста") },
        );
        return cancel();
      }
      if (prefs.current.confirmPaste && /[\r\n]/.test(text)) {
        confirm(text);
        return cancel();
      }
      // xterm synchronously emits the paste, including bracketed paste
      // markers when requested by the program running in the terminal.
      inserting = true;
      try {
        terminal.paste(text);
      } finally {
        inserting = false;
      }
      for (const data of after) send(data);
    }
  }
  async function paste() {
    if (!active() || terminal.options.disableStdin) return;
    terminal.focus();
    const read: Read = { after: [] };
    reads.push(read);
    try {
      if (writing) await writing;
      if (!reads.includes(read)) return;
      read.text =
        isTauri() && navigator.platform.startsWith("Win")
          ? await invoke<string>("terminal_clipboard", { id })
          : await navigator.clipboard.readText();
    } catch {
      read.text = null;
    }
    if (reads.includes(read)) flush();
  }

  node.addEventListener("mousedown", beginSelection, true);
  node.addEventListener("focusout", cancel);
  window.addEventListener("blur", cancel);
  return {
    copy,
    paste,
    input,
    cancel,
    dispose() {
      live = false;
      cancel();
      node.removeEventListener("mousedown", beginSelection, true);
      node.removeEventListener("focusout", cancel);
      window.removeEventListener("blur", cancel);
    },
  };
}
