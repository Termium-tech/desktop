import { nativeError } from "./bridge";
import { tr } from "./i18n";
import { Channel, invoke } from "./bridge";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Modal } from "./Dialogs";
import type { Settings } from "./model";
import { isTerminalControl, shortcutMatches, snippetShortcut, validSnippet } from "./preferences";
import { TerminalControls, type ClipboardStatus } from "./TerminalControls";
import { terminalClipboard } from "./terminalClipboard";
import { fontStyle, loadFont } from "./fonts";
import { terminalPalette } from "./themes";
import { highlightViewport } from "./terminalHighlights";

type Props = {
  id: string;
  onReady: () => void;
  onEndedChange?: (ended: boolean) => void;
  visible: boolean;
  prefs: Settings;
  changeControls: (value: Settings["terminalControls"]) => void;
  backspace?: "" | "bs" | "del";
  search: boolean;
  toggleSearch: (v: boolean) => void;
  reconnect?: () => void;
};
const options = (s: Settings) => ({
  fontSize: s.fontSize,
  ...fontStyle(s.fontFamily),
  cursorStyle: s.cursor,
  cursorBlink: s.blink,
  theme: terminalPalette(s),
  lineHeight: s.lineHeight,
  scrollback: s.scrollback,
  scrollOnUserInput: s.scrollOnInput,
  rightClickSelectsWord: s.terminalControls === "adapted" && s.rightClickSelectsWord,
  altClickMovesCursor: s.altClickMovesCursor,
  drawBoldTextInBrightColors: s.boldBright,
  macOptionIsMeta: s.macOptionIsMeta,
});

// Throttle repeated BEL characters from noisy programs.
let audio: AudioContext | undefined;
let lastBell = -Infinity;
function ring() {
  if (!window.AudioContext || performance.now() - lastBell < 450) return;
  lastBell = performance.now();
  const context = (audio ??= new AudioContext());
  const tone = context.createOscillator();
  const gain = context.createGain();
  const now = context.currentTime;
  tone.frequency.value = 830;
  gain.gain.setValueAtTime(0.055, now);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);
  tone.connect(gain).connect(context.destination);
  tone.start(now);
  tone.stop(now + 0.15);
}

function SnippetPicker({
  snippets,
  close,
  insert,
}: {
  snippets: string[];
  close: () => void;
  insert: (item: string) => void;
}) {
  const [query, filter] = useState("");
  const matches = snippets.filter((item) => item.toLowerCase().includes(query.toLowerCase()));
  return (
    <Modal title={tr("Шаблоны команд")} close={close}>
      <input
        data-initial-focus
        placeholder={tr("Найти команду")}
        aria-label={tr("Найти команду")}
        value={query}
        onChange={(event) => filter(event.target.value)}
      />
      {!matches.length ? (
        <p>{snippets.length ? tr("Нет совпадений") : tr("Добавьте шаблоны в настройках терминала.")}</p>
      ) : (
        <div className="pref-snippets">
          {matches.map((item) => (
            <div key={item}>
              <code>{item}</code>
              <button className="secondary" onClick={() => insert(item)}>
                {tr("Вставить без Enter")}
              </button>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

export default function TerminalView({
  id,
  onReady,
  onEndedChange,
  visible,
  prefs,
  changeControls,
  search,
  toggleSearch,
  reconnect,
  backspace,
}: Props) {
  const box = useRef<HTMLDivElement>(null);
  const api = useRef<{
    terminal: Terminal;
    fit: FitAddon;
    find: SearchAddon;
    clipboard: ReturnType<typeof terminalClipboard>;
  } | null>(null);
  const [ended, setEnded] = useState("");
  const [phrase, setPhrase] = useState("");
  const [failed, setFailed] = useState(false);
  const [restart, setRestart] = useState(0);
  const [paste, setPaste] = useState("");
  const [picking, setPicking] = useState(false);
  const [status, report] = useState<ClipboardStatus | null>(null);
  const reconnectAction = useRef(reconnect);
  reconnectAction.current = reconnect;
  const notifyEnded = useRef(onEndedChange);
  notifyEnded.current = onEndedChange;
  const initial = useRef(prefs);
  initial.current = prefs;

  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => report(null), status.error ? 3500 : 1250);
    return () => clearTimeout(timer);
  }, [status]);

  useEffect(() => {
    const node = box.current!;
    const terminal = new Terminal({
      ...options(initial.current),
      allowProposedApi: true, // xterm requires this for keyword decorations.
      allowTransparency: false,
    });
    const fit = new FitAddon();
    const find = new SearchAddon();
    terminal.loadAddon(fit);
    terminal.loadAddon(find);
    terminal.open(node);
    terminal.onBell(() => {
      if (initial.current.bell) ring();
    });
    let alive = true;
    let input = Promise.resolve();
    let running = false;
    const end = (message: string) => {
      if (!alive || !running) return;
      running = false;
      terminal.options.disableStdin = true;
      // Hide xterm's cursor after pending writes, without changing scrollback.
      terminal.write("\x1b[?25l");
      clipboard.cancel();
      setPaste("");
      setPicking(false);
      setEnded(nativeError(message) || tr("Сеанс завершён"));
      notifyEnded.current?.(true);
    };
    const clipboard = terminalClipboard({
      id,
      node,
      terminal,
      prefs: initial,
      report,
      confirm: setPaste,
      send(data) {
        input = input
          .then(async () => {
            if (alive && running) await invoke("terminal_input", { id, data });
          })
          .catch((e) => end(String(e)));
      },
    });
    api.current = { terminal, fit, find, clipboard };
    terminal.attachCustomKeyEventHandler((e) => {
      if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.code === "KeyR") {
        e.preventDefault();
        if (e.type === "keydown" && running) terminal.input("\x12", true);
        return false;
      }
      if (isTerminalControl(e)) {
        if (e.type !== "keydown") return false;
        const raw = e.ctrlKey && !e.shiftKey && initial.current.terminalControls === "classic";
        const c = e.code === "KeyC";
        // Cmd+V invokes WebKit's native paste event, checked by onPasteCapture.
        if (!c && e.metaKey && !e.shiftKey && navigator.platform.startsWith("Mac")) return false;
        e.preventDefault();
        if (e.repeat) return false;
        if (raw) {
          if (running) terminal.input(c ? "\x03" : "\x16", true);
        } else if (c) clipboard.copy(true);
        else if (running) void clipboard.paste();
        return false;
      }
      if (backspace && e.key === "Backspace" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (e.type === "keydown") {
          e.preventDefault();
          if (running) terminal.input(backspace === "bs" ? "\x08" : "\x7f", true);
        }
        return false;
      }
      if (initial.current.snippetSuggestions && shortcutMatches(e, snippetShortcut)) {
        e.preventDefault();
        if (e.type === "keydown" && !e.repeat && running) setPicking(true);
        return false;
      }
      if (shortcutMatches(e, initial.current.findShortcut)) {
        if (e.type === "keydown") {
          e.preventDefault();
          toggleSearch(true);
        }
        return false;
      }
      return true;
    });
    const resize = () => {
      if (node.clientWidth && node.clientHeight) fit.fit();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    const output = new Channel<ArrayBuffer>((data) => {
      if (!alive) return;
      if (!data.byteLength) {
        end(tr("Сеанс завершён"));
        if (initial.current.autoReconnect && reconnectAction.current) {
          // A normal shell exit leaves the SSH transport open.
          void invoke<boolean>("shell_disconnected", { id })
            .then((disconnected) => {
              if (
                alive &&
                disconnected &&
                initial.current.autoReconnect &&
                node.clientWidth &&
                !document.querySelector("dialog[open]")
              )
                reconnectAction.current?.();
            })
            .catch(() => {});
        }
        return;
      }
      terminal.write(new Uint8Array(data), () => {
        if (alive) void invoke("terminal_ack", { id }).catch(() => {});
      });
    });
    terminal.onResize(({ cols, rows }) => {
      if (running) void invoke("terminal_resize", { id, cols, rows }).catch(() => {});
    });
    const start = async () => {
      await loadFont(initial.current.fontFamily, initial.current.fontSize);
      if (!alive) return;
      resize();
      if (node.clientWidth) terminal.focus();
      const { cols, rows } = terminal;
      // Preserve input order even if the PTY is still starting.
      running = true;
      input = invoke<void>("start_terminal", { id, cols, rows, output }).catch((e) => end(String(e)));
      terminal.onData(clipboard.input);
      await input;
      if (alive && running) onReady();
      if (alive && running && (cols !== terminal.cols || rows !== terminal.rows)) {
        void invoke("terminal_resize", { id, cols: terminal.cols, rows: terminal.rows }).catch(() => {});
      }
    };
    void start();
    return () => {
      alive = false;
      clipboard.dispose();
      observer.disconnect();
      terminal.dispose();
      api.current = null;
    };
  }, [id, restart, toggleSearch, onReady]);

  useEffect(() => {
    const terminal = api.current?.terminal;
    if (!prefs.webgl || !terminal) return;
    let gpu: WebglAddon | undefined;
    try {
      gpu = new WebglAddon();
      gpu.onContextLoss(() => gpu?.dispose());
      terminal.loadAddon(gpu);
      return () => gpu?.dispose();
    } catch {
      // Fall back to the DOM renderer on devices without WebGL2.
      gpu?.dispose();
    }
  }, [id, restart, toggleSearch, prefs.webgl]);

  useEffect(() => {
    const terminal = api.current?.terminal;
    if (terminal && visible && prefs.highlight) return highlightViewport(terminal, prefs);
  }, [
    id,
    restart,
    toggleSearch,
    onReady,
    visible,
    prefs.highlight,
    prefs.highlightRules,
    prefs.palette,
    prefs.customPalettes,
  ]);

  useEffect(() => {
    const current = api.current;
    if (!current || !visible) return;
    let active = true;
    void loadFont(prefs.fontFamily, prefs.fontSize).then(() => {
      if (!active || api.current !== current) return;
      current.terminal.clearTextureAtlas();
      current.fit.fit();
      current.terminal.refresh(0, current.terminal.rows - 1);
    });
    return () => {
      active = false;
    };
  }, [id, restart, toggleSearch, onReady, visible, prefs.fontFamily, prefs.fontSize]);

  useEffect(() => {
    const t = api.current;
    if (!t) return;
    if (!visible || search) t.clipboard.cancel();
    t.terminal.options = options(prefs);
    if (visible && !search) {
      t.find.clearDecorations();
      t.fit.fit();
      if (!document.querySelector("dialog[open]")) t.terminal.focus();
    }
  }, [prefs, visible, search]);
  const findText = (value: string, previous = false) => {
    setPhrase(value);
    const f = api.current?.find;
    if (!f || !value) {
      setFailed(false);
      f?.clearDecorations();
      return;
    }
    const found = previous ? f.findPrevious(value) : f.findNext(value);
    setFailed(!found);
  };
  return (
    <section
      className="terminal-area"
      hidden={!visible}
      style={{ background: terminalPalette(prefs).background }}
    >
      <div
        ref={box}
        className="term-box"
        onMouseDownCapture={(event) => {
          if (event.button === 2 && prefs.terminalControls === "classic" && !event.shiftKey) {
            event.stopPropagation();
            event.preventDefault();
          }
        }}
        onContextMenuCapture={(event) => {
          event.preventDefault();
          if (prefs.terminalControls !== "classic" || event.shiftKey || ended) return;
          event.stopPropagation();
          void api.current?.clipboard.paste();
        }}
        onPasteCapture={(event) => {
          if (!prefs.confirmPaste || ended) return;
          const text = event.clipboardData.getData("text/plain");
          if (!/[\r\n]/.test(text)) return;
          event.preventDefault();
          event.stopPropagation();
          setPaste(text);
        }}
      />
      {visible && !ended && (
        <TerminalControls
          mode={prefs.terminalControls}
          change={changeControls}
          status={status}
          focus={() => api.current?.terminal.focus()}
          send={(data) => api.current?.terminal.input(data, true)}
        />
      )}
      {picking && visible && !ended && (
        <SnippetPicker
          snippets={prefs.snippets}
          close={() => setPicking(false)}
          insert={(item) => {
            if (validSnippet(item) && prefs.snippets.includes(item)) api.current?.terminal.paste(item);
            setPicking(false);
          }}
        />
      )}
      {paste && (
        <Modal title={tr("Вставить текст с переносами строк?")} close={() => setPaste("")}>
          <p>{tr("Оболочка может выполнить команды сразу после вставки. Проверьте текст.")}</p>
          <pre className="paste-preview">{paste}</pre>
          <footer>
            <button className="secondary" data-initial-focus onClick={() => setPaste("")}>
              {tr("Отмена")}
            </button>
            <button
              className="primary"
              onClick={() => {
                api.current?.terminal.paste(paste);
                setPaste("");
              }}
            >
              {tr("Вставить")}
            </button>
          </footer>
        </Modal>
      )}
      {search && (
        <div className="find">
          <input
            aria-label={tr("Поиск по терминалу")}
            placeholder={tr("Найти в терминале")}
            value={phrase}
            autoFocus
            onChange={(e) => findText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") toggleSearch(false);
              if (e.key === "Enter") findText(phrase, e.shiftKey);
            }}
          />
          {failed && <small>{tr("Нет совпадений")}</small>}
          <button className="icon" title={tr("Назад")} onClick={() => findText(phrase, true)}>
            <ArrowUp />
          </button>
          <button className="icon" title={tr("Вперёд")} onClick={() => findText(phrase)}>
            <ArrowDown />
          </button>
          <button className="icon" title={tr("Закрыть")} onClick={() => toggleSearch(false)}>
            <X />
          </button>
        </div>
      )}
      {ended && (
        <div className="ended" style={{ color: terminalPalette(prefs).foreground }}>
          {ended}
          <button
            className="secondary"
            onClick={
              reconnect ??
              (() => {
                setEnded("");
                onEndedChange?.(false);
                setRestart((n) => n + 1);
              })
            }
          >
            {reconnect ? tr("Подключиться заново") : tr("Открыть терминал заново")}
          </button>
        </div>
      )}
    </section>
  );
}
