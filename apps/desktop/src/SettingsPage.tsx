import { tr } from "./i18n";
import { plainInput } from "./StyleControls";
import { FontNotices } from "./FontNotices";
import { ReleaseSettings } from "./ReleaseSettings";
import { Language } from "./Language";
import { ApplicationThemes, TerminalPalettes } from "./ThemeSettings";
import { HighlightSettings } from "./HighlightSettings";
import { TerminalJumps, TerminalTypography } from "./TerminalTypography";
import { appTheme, isUserId } from "./themes";
import { resetColors, standardRules } from "./highlightRules";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  BookOpen,
  Bug,
  Check,
  CircleUserRound,
  Clock3,
  Copy,
  FlaskConical,
  FolderOpen,
  History,
  Info,
  Keyboard,
  Lightbulb,
  Moon,
  RotateCcw,
  SlidersHorizontal,
  SquareTerminal,
  X,
} from "lucide-react";
import { version } from "../package.json";
import { invoke } from "./bridge";
import { playSuccess, prepareSound } from "./fileSound";
import { cmd, mac } from "./Chrome";
import type { Settings } from "./model";
import {
  cursors,
  defaults,
  heights,
  shortcutFor,
  shortcuts,
  snippetShortcut,
  terminalControls,
  termTypes,
  uiSizes,
  uiScale,
  validSnippet,
  validShell,
} from "./preferences";

type Props = {
  refreshSystems?: ReactNode;
  account: ReactNode;
  settings: Settings;
  update: (settings: Settings) => void;
  close: () => void;
  initialSection: string;
};

const sections = {
  get account() {
    return tr("Аккаунт");
  },
  get general() {
    return tr("Основные");
  },
  get terminal() {
    return tr("Терминал");
  },
  sftp: "SFTP",
  get logs() {
    return tr("Журнал");
  },
  get shortcuts() {
    return tr("Горячие клавиши");
  },
  get appearance() {
    return tr("Тема");
  },
  get docs() {
    return tr("Документация");
  },
  get feature() {
    return tr("Предложить функцию");
  },
  get bug() {
    return tr("Сообщить об ошибке");
  },
  get beta() {
    return tr("Бета-программа");
  },
  get changelog() {
    return tr("Список изменений");
  },
  get about() {
    return tr("О приложении");
  },
};
const sectionIcons = {
  account: CircleUserRound,
  general: SlidersHorizontal,
  terminal: SquareTerminal,
  sftp: FolderOpen,
  logs: Clock3,
  shortcuts: Keyboard,
  appearance: Moon,
  docs: BookOpen,
  feature: Lightbulb,
  bug: Bug,
  beta: FlaskConical,
  changelog: History,
  about: Info,
};
const sizeLabel = (size: Settings["uiSize"]) => size + " · " + Math.round(uiScale[size] * 100) + "%";

function Group({ title, children, anchor }: { anchor?: string; title?: string; children: ReactNode }) {
  return (
    <section className="pref-group" data-anchor={anchor}>
      {title && <h2>{title}</h2>}
      <div>{children}</div>
    </section>
  );
}
function Toggle({
  label,
  hint,
  value,
  change,
}: {
  label: string;
  hint?: string;
  value: boolean;
  change: (value: boolean) => void;
}) {
  return (
    <label className="pref-row pref-switch">
      <span>
        {label}
        {hint && <small>{hint}</small>}
      </span>
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={value}
        onChange={(e) => change(e.target.checked)}
      />
    </label>
  );
}

function Choice<T extends string | number>({
  label,
  value,
  values,
  describe = String,
  change,
}: {
  label: string;
  value: T;
  values: readonly T[];
  describe?: (item: T) => string;
  change: (item: T) => void;
}) {
  return (
    <label className="pref-row">
      {label}
      <select value={value} onChange={(e) => change(values[e.target.selectedIndex]!)}>
        {values.map((item) => (
          <option value={item} key={item}>
            {describe(item)}
          </option>
        ))}
      </select>
    </label>
  );
}

const keys = <T extends object>(obj: T) => Object.keys(obj) as (keyof T)[];
type PaneProps = { s: Settings; change: (patch: Partial<Settings>) => void };

function Appearance({ s, change }: PaneProps) {
  return (
    <Group title={tr("Оформление")}>
      <ApplicationThemes s={s} change={change} />
      <Choice
        label={tr("Размер интерфейса")}
        value={s.uiSize}
        values={uiSizes}
        describe={sizeLabel}
        change={(uiSize) => change({ uiSize })}
      />
    </Group>
  );
}

function NumberSetting({
  label,
  value,
  max,
  change,
}: {
  label: string;
  value: number;
  max: number;
  change: (v: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = draft !== null && (!/^\d+$/.test(draft) || Number(draft) > max);
  return (
    <label className="pref-numeric">
      {label}
      <input
        type="number"
        autoComplete="off"
        min={0}
        max={max}
        value={draft ?? value}
        aria-invalid={invalid}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          // Don't trim the running terminal's history while typing an intermediate digit.
          if (draft !== null && !invalid) change(Number(draft));
          setDraft(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
      {invalid && <small role="alert">{tr("Укажите целое число от 0 до {0}", max)}</small>}
    </label>
  );
}
function SnippetEditor({ s, change }: PaneProps) {
  const [draft, setDraft] = useState("");
  const [rejected, reject] = useState(false);
  const text = draft.trim();
  const invalid =
    rejected || !validSnippet(draft) || s.snippets.includes(text) || s.snippets.length >= 32;
  const add = () => {
    if (invalid) return;
    change({ snippets: [...s.snippets, text] });
    setDraft("");
  };
  return (
    <div className="pref-snippets">
      <p>
        {tr("Нажмите") + " "}
        <kbd>{snippetShortcut}</kbd>
        {" " + tr("в терминале для поиска шаблона. Команда вставляется только по кнопке, без Enter.")}
      </p>
      <p>
        {tr("Шаблоны сохраняются на этом устройстве открытым текстом. Не добавляйте пароли и токены.")}
      </p>
      <div>
        <input
          {...plainInput}
          aria-label={tr("Новый шаблон команды")}
          value={draft}
          placeholder={tr("Например, git status")}
          onChange={(event) => {
            reject(false);
            setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") add();
          }}
          onPaste={(event) => {
            const value = event.clipboardData.getData("text/plain");
            if (!validSnippet(value)) {
              event.preventDefault();
              reject(true);
            }
          }}
        />
        <button className="secondary" disabled={invalid} onClick={add}>
          {tr("Добавить")}
        </button>
      </div>
      {s.snippets.length >= 32 ? (
        <small>{tr("Достигнут лимит в 32 шаблона.")}</small>
      ) : (
        (text || rejected) &&
        invalid && (
          <small role="alert">
            {s.snippets.includes(text)
              ? tr("Такой шаблон уже существует.")
              : tr("Допустима одна строка до 256 символов без управляющих знаков.")}
          </small>
        )
      )}
      {s.snippets.map((item) => (
        <div key={item}>
          <code>{item}</code>
          <button
            className="icon"
            aria-label={tr("Удалить шаблон {0}", item)}
            onClick={() => change({ snippets: s.snippets.filter((value) => value !== item) })}
          >
            <X />
          </button>
        </div>
      ))}
    </div>
  );
}

function HistoryImport({ s, change }: PaneProps) {
  const [lines, preview] = useState<string[]>([]);
  const [selected, select] = useState<string[]>([]);
  const [message, report] = useState("");
  const reader = useRef<FileReader | null>(null);
  useLayoutEffect(() => () => reader.current?.abort(), []);
  useLayoutEffect(() => {
    preview((previous) => previous.filter((item) => !s.snippets.includes(item)));
    select((previous) => previous.filter((item) => !s.snippets.includes(item)));
  }, [s.snippets]);
  function clear() {
    reader.current?.abort();
    preview([]);
    select([]);
    report("");
  }
  function read(file: File) {
    clear();
    if (file.size > 1024 * 1024) return report(tr("Размер файла превышает 1 МиБ."));
    const source = new FileReader();
    reader.current = source;
    source.onerror = () => report(tr("Не удалось прочитать файл."));
    source.onload = () => {
      if (reader.current !== source) return;
      reader.current = null;
      const text = String(source.result);
      if (/[\0\uFFFD]/.test(text)) return report(tr("Выберите текстовый файл в кодировке UTF-8."));
      const rows = text.replace(/\r?\n$/, "").split(/\r?\n/, 5001);
      if (rows.length > 5000) return report(tr("В файле больше 5 000 строк."));
      const commands = new Set<string>();
      let continuation = false;
      for (const row of rows) {
        const skip = continuation;
        continuation = /[\\\x60]$/.test(row);
        const value = row.replace(/^: \d+:\d+;/, "");
        if (skip || continuation || !validSnippet(value) || value.trim().startsWith("#")) continue;
        if (!s.snippets.includes(value.trim())) commands.add(value.trim());
      }
      const options = [...commands].reverse().slice(0, 200);
      preview(options);
      report(
        options.length ? tr("Проверьте команды и отметьте нужные.") : tr("Подходящих новых команд нет."),
      );
    };
    report(tr("Читаем файл…"));
    source.readAsText(file, "UTF-8");
  }
  const remaining = 32 - s.snippets.length;
  return (
    <details
      className="pref-command pref-import"
      onToggle={(e) => {
        if (!e.currentTarget.open) clear();
      }}
    >
      <summary>{tr("Импорт истории команд")}</summary>
      <p>
        {tr(
          "Выберите локальный файл UTF-8 до 1 МиБ и 5 000 строк. В списке появятся до 200 последних уникальных команд. При импорте команды не выполняются.",
        )}
      </p>
      <p>
        <b>{tr("Не отмечайте строки с паролями и токенами.")}</b>
        {" " + tr("Выбранные команды сохранятся на устройстве открытым текстом.")}
      </p>
      <input
        type="file"
        aria-label={tr("Файл истории команд")}
        disabled={remaining === 0}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) read(file);
        }}
      />
      <p role="status">{message}</p>
      {!!lines.length && (
        <>
          <div className="pref-import-list">
            {lines.map((item) => {
              const checked = selected.includes(item);
              return (
                <label key={item}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!checked && selected.length >= remaining}
                    onChange={() =>
                      select(checked ? selected.filter((value) => value !== item) : [...selected, item])
                    }
                  />
                  <code>{item}</code>
                </label>
              );
            })}
          </div>
          <p>{tr("Выбрано {0} из {1} доступных мест.", selected.length, remaining)}</p>
          <button className="secondary" onClick={clear}>
            {tr("Отмена")}
          </button>
          <button
            className="primary"
            disabled={!selected.length || selected.length > remaining}
            onClick={() => {
              change({ snippets: [...s.snippets, ...selected] });
              clear();
              report(tr("Добавлено шаблонов — {0}", selected.length));
            }}
          >
            {tr("Добавить выбранные")}
          </button>
        </>
      )}
    </details>
  );
}

function TerminalSettings({ s, change, refreshSystems }: PaneProps & { refreshSystems?: ReactNode }) {
  const [shellPath, setPath] = useState<string | null>(null);
  return (
    <>
      <TerminalJumps />
      <Group title={tr("Управление терминалом")} anchor="input">
        <div className="pref-controls" role="group" aria-label={tr("Режим управления")}>
          {keys(terminalControls).map((mode) => (
            <button
              type="button"
              key={mode}
              aria-pressed={s.terminalControls === mode}
              aria-label={terminalControls[mode]}
              onClick={() => change({ terminalControls: mode })}
            >
              <span>
                {terminalControls[mode]}
                {s.terminalControls === mode && <Check />}
              </span>
              <small>
                {mode === "classic"
                  ? tr(
                      "Выделение копирует текст, правая кнопка вставляет. Ctrl+C и Ctrl+V уходят в терминал.",
                    )
                  : tr("Ctrl+C копирует выделенный текст. Ctrl+V вставляет из буфера обмена.")}
              </small>
            </button>
          ))}
        </div>
        <p>{tr("Кнопки внизу терминала отправляют Ctrl+C и Ctrl+V прямо в сеанс в любом режиме.")}</p>
        <Toggle
          label={tr("Подтверждать многострочную вставку")}
          hint={tr("Также проверять текст с переносом строки в конце.")}
          value={s.confirmPaste}
          change={(confirmPaste) => change({ confirmPaste })}
        />
      </Group>
      <Group title={tr("Настройки терминала")}>
        <Toggle
          label={tr("Автодополнение из шаблонов")}
          value={s.snippetSuggestions}
          change={(snippetSuggestions) => change({ snippetSuggestions })}
        />
        {s.snippetSuggestions && (
          <>
            <SnippetEditor s={s} change={change} />
            <HistoryImport s={s} change={change} />
          </>
        )}
        <Toggle
          label={tr("Автопереподключение")}
          hint={tr("При обрыве SSH повторно подключаться в активном сеансе.")}
          value={s.autoReconnect}
          change={(autoReconnect) => change({ autoReconnect })}
        />
        <Toggle label={tr("Звуковой сигнал")} value={s.bell} change={(bell) => change({ bell })} />
        <Toggle
          label={tr("Яркие цвета для жирного текста")}
          value={s.boldBright}
          change={(boldBright) => change({ boldBright })}
        />
        {mac && (
          <Toggle
            label={tr("Использовать Option как Meta")}
            value={s.macOptionIsMeta}
            change={(macOptionIsMeta) => change({ macOptionIsMeta })}
          />
        )}
        <Choice
          label={tr("Тип эмуляции терминала")}
          value={s.termType}
          values={termTypes}
          change={(termType) => change({ termType })}
        />
      </Group>
      <TerminalTypography s={s} change={change} />
      <TerminalPalettes s={s} change={change} />
      <HighlightSettings s={s} change={change} />
      <Group title={tr("Курсор и ввод")} anchor="session">
        <Choice
          label={tr("Межстрочный интервал")}
          value={s.lineHeight}
          values={heights}
          describe={(v) => Math.round(v * 100) + "%"}
          change={(lineHeight) => change({ lineHeight })}
        />
        <Choice
          label={tr("Форма курсора")}
          value={s.cursor}
          values={keys(cursors)}
          describe={(v) => cursors[v]}
          change={(cursor) => change({ cursor })}
        />
        <Toggle label={tr("Мигающий курсор")} value={s.blink} change={(blink) => change({ blink })} />
        <Toggle
          label={tr("Перемещать курсор по Alt + клику")}
          value={s.altClickMovesCursor}
          change={(altClickMovesCursor) => change({ altClickMovesCursor })}
        />
        {s.terminalControls === "adapted" && (
          <Toggle
            label={tr("Выделять слово правой кнопкой мыши")}
            value={s.rightClickSelectsWord}
            change={(rightClickSelectsWord) => change({ rightClickSelectsWord })}
          />
        )}
      </Group>
      <Group title={tr("Локальный терминал")}>
        <p>
          {tr(
            "Укажите полный путь к оболочке без аргументов или оставьте поле пустым для запуска стандартной оболочки.",
          )}
        </p>
        <label className="pref-numeric">
          {tr("Путь к программе")}
          <input
            {...plainInput}
            value={shellPath ?? s.localShell}
            placeholder={mac ? "$SHELL" : "Windows PowerShell"}
            aria-invalid={shellPath !== null && !validShell(shellPath)}
            onChange={(event) => setPath(event.target.value)}
            onBlur={() => {
              if (shellPath !== null && validShell(shellPath)) change({ localShell: shellPath });
              setPath(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
          />
          {shellPath !== null && !validShell(shellPath) && (
            <small role="alert">{tr("Укажите абсолютный путь к исполняемому файлу.")}</small>
          )}
        </label>
      </Group>
      <Group title={tr("Интервал Keepalive")}>
        <p>
          {tr(
            "Как часто отправлять служебные пакеты в новых SSH-сеансах. Укажите 0, чтобы отключить их.",
          )}
        </p>
        <NumberSetting
          label={tr("Интервал в секундах")}
          value={s.keepAlive}
          max={3600}
          change={(keepAlive) => change({ keepAlive })}
        />
      </Group>
      <Group>
        <Toggle
          label={tr("Определять ОС сервера")}
          hint={tr(
            "После входа по SSH или SFTP, до открытия вкладки. Значок сохраняется на этом устройстве.",
          )}
          value={s.detectOS}
          change={(detectOS) => change({ detectOS })}
        />
        {s.detectOS && refreshSystems}
        <details className="pref-command">
          <summary>{tr("Как определяется система")}</summary>
          <p>
            {tr(
              "В режиме SFTP клиент читает доступные файлы os-release и сведения SSH. Терминал при этом не запускается.",
            )}
          </p>
          <p>
            {tr(
              "В SSH клиент запускает одну команду чтения на отдельном канале. Для Linux, macOS и BSD используется",
            )}
          </p>
          <code>cat /etc/os-release || cat /usr/lib/os-release || uname -s</code>
          <p>{tr("Для серверов с OpenSSH для Windows используется")}</p>
          <code>
            powershell.exe -NoLogo -NoProfile -NonInteractive -Command "(Get-CimInstance -ClassName
            Win32_OperatingSystem -Property ProductType).ProductType"
          </code>
        </details>
      </Group>
      <Group title={tr("Буфер прокрутки")}>
        <p>
          {tr(
            "При уменьшении лимита старые строки удаляются. Укажите 0, чтобы отключить историю вывода.",
          )}
        </p>
        <NumberSetting
          label={tr("Количество строк")}
          value={s.scrollback}
          max={100000}
          change={(scrollback) => change({ scrollback })}
        />
        <Toggle
          label={tr("Прокручивать вниз при вводе")}
          value={s.scrollOnInput}
          change={(scrollOnInput) => change({ scrollOnInput })}
        />
      </Group>
      <Group title={tr("Производительность")}>
        <Toggle
          label={tr("Аппаратное ускорение WebGL")}
          hint={tr("Если видеокарта не поддерживает WebGL, используется обычная отрисовка.")}
          value={s.webgl}
          change={(webgl) => change({ webgl })}
        />
      </Group>
      <Group>
        <Toggle
          label={tr("Требовать постквантовый обмен ключами")}
          hint={tr(
            "Включите, чтобы подключаться только к серверам с ML-KEM-768 и X25519. По умолчанию клиент выбирает этот обмен, если сервер его поддерживает.",
          )}
          value={s.postQuantum}
          change={(postQuantum) => change({ postQuantum })}
        />
      </Group>
    </>
  );
}

function Keycaps({ combo }: { combo: string }) {
  return (
    <span className="pref-keys">
      {combo.split("+").map((k) => (
        <kbd key={k}>{k}</kbd>
      ))}
    </span>
  );
}
function Shortcuts({ s, change }: PaneProps) {
  const [editing, edit] = useState<keyof typeof shortcuts | null>(null);
  const [error, report] = useState("");
  const terminal = mac || s.terminalControls === "adapted" ? cmd : cmd + "+Shift";
  const fixed = {
    [tr("Закрыть настройки")]: "Esc",
    [tr("Выбрать хост в поиске")]: "↑+↓",
    [tr("Открыть выбранный хост")]: "Enter",
    [tr("Открыть другим протоколом")]: "Shift+Enter",
    [tr("Изменить хост в поиске")]: cmd + "+E",
    [tr("Действия с хостом")]: cmd + "+Enter",
    [tr("Команды в строке поиска")]: ">",
    [tr("Следующее совпадение")]: "Enter",
    [tr("Предыдущее совпадение")]: "Shift+Enter",
    [tr("Копировать выделенный текст")]: terminal + "+C",
    [tr("Вставить из буфера обмена")]: terminal + "+V",
    [tr("Шаблоны команд, если включены")]: snippetShortcut,
  };
  return (
    <>
      <Group title={tr("Горячие клавиши")}>
        <p>
          {tr(
            "Выберите сочетание и нажмите {0} с буквой или запятой. Можно добавить Shift. Для отмены нажмите Esc.",
            cmd,
          )}
        </p>
        {keys(shortcuts).map((key) => (
          <div className="pref-row" key={key}>
            {shortcuts[key]}
            <button
              aria-label={tr("Изменить сочетание — {0}", shortcuts[key])}
              aria-pressed={editing === key}
              className="pref-assign"
              onClick={() => {
                edit(editing === key ? null : key);
                report("");
              }}
              onBlur={() => {
                edit(null);
                report("");
              }}
              onKeyDown={(event) => {
                if (editing !== key || event.key === "Tab") return;
                event.preventDefault();
                event.stopPropagation();
                if (event.key === "Escape") {
                  edit(null);
                  report("");
                  return;
                }
                if (["Control", "Shift", "Meta", "Alt"].includes(event.key)) return;
                const next = shortcutFor(event.nativeEvent);
                if (!next) return report(tr("Используйте {0} и букву или запятую.", cmd));
                const conflict = keys(shortcuts).find((k) => key !== k && s[k] === next);
                if (conflict)
                  return report(tr("Сочетание уже назначено действию «{0}».", shortcuts[conflict]));
                if (next === cmd + "+E")
                  return report(tr("Сочетание открывает редактор хоста в поиске."));
                if (
                  Object.values(fixed).includes(next) ||
                  /^(Ctrl|⌘)\+([ACVXZ]|Shift\+[CV])$/.test(next)
                )
                  return report(tr("Сочетание используется для редактирования текста."));
                change({ [key]: next });
                edit(null);
                report("");
              }}
            >
              {editing === key ? tr("Нажмите клавиши…") : <Keycaps combo={s[key]} />}
            </button>
          </div>
        ))}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </Group>
      <Group title={tr("Стандартные сочетания")}>
        <p>
          {tr("Управление терминалом ·") + " "}
          {terminalControls[s.terminalControls]}.{" "}
          {s.terminalControls === "classic"
            ? tr("Выделите текст, чтобы скопировать. Нажмите правую кнопку мыши, чтобы вставить.")
            : tr("Для прерывания программы нажмите кнопку Ctrl+C внизу терминала.")}
        </p>
        {Object.entries(fixed).map(([label, combo]) => (
          <div key={label} className="pref-row">
            {label}
            <Keycaps combo={combo} />
          </div>
        ))}
      </Group>
    </>
  );
}
function buildPlatform() {
  const arch = (window as Window & { __TERMIUM_ARCH__?: string }).__TERMIUM_ARCH__;
  if (navigator.platform.startsWith("Mac")) {
    if (arch === "aarch64") return "macOS · Apple Silicon";
    if (arch === "x86_64") return "macOS · Intel";
    return "macOS";
  }
  if (navigator.platform.startsWith("Win")) {
    if (arch === "x86_64") return "Windows x64";
    if (arch === "aarch64") return "Windows ARM64";
    return "Windows";
  }
  return navigator.platform;
}

function Feedback({ bug }: { bug: boolean }) {
  const [text, edit] = useState(
    "termium " +
      version +
      " · " +
      buildPlatform() +
      "\n\n" +
      (bug
        ? tr(
            "Что произошло\n\nШаги для повторения\n1. \n2. \n\nОжидаемый результат\n\nФактический результат",
          ) + "\n"
        : tr(
            "Какую задачу я решаю\n\nКак я решаю её сейчас\n\nЧто хотелось бы добавить\n\nПример использования",
          ) + "\n"),
  );
  const [status, report] = useState("");
  async function openContact() {
    try {
      await invoke("open_feedback_contact");
    } catch {
      report(tr("Откройте Telegram и найдите @swat1x."));
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      report(tr("Скопировано"));
    } catch {
      report(tr("Выделите текст и нажмите {0}+C", cmd));
    }
  }
  return (
    <div className="pref-feedback">
      <p>
        {tr("Отправьте") + " "}
        {bug ? tr("отчёт об ошибке") : tr("предложение")}
        {" " + tr("в Telegram")}{" "}
        <button
          type="button"
          className="pref-contact"
          onClick={openContact}
          title={tr("Открыть Telegram")}
        >
          @swat1x
        </button>
        {tr(". Заполните шаблон, скопируйте текст и вставьте его в чат.")}
      </p>
      <p>
        {tr(
          "Уберите пароли, ключи, пути к ним и адреса серверов. Черновик останется в этом окне до закрытия раздела.",
        )}
      </p>
      <textarea
        autoComplete="off"
        aria-label={tr("Текст обращения")}
        value={text}
        onChange={(e) => {
          edit(e.target.value);
          report("");
        }}
      />
      <button className="secondary" disabled={!text.trim()} onClick={copy}>
        <Copy />
        {tr("Скопировать")}
      </button>
      <small role="status">{status}</small>
    </div>
  );
}

function Help({ page, s }: { page: string; s: Settings }) {
  switch (page) {
    case "docs":
      return (
        <>
          <Group title={sections.docs}>
            <div className="pref-prose">
              <p>
                <b>{tr("Поиск.")}</b>
                {" " + tr("Нажмите") + " "}
                {s.quickShortcut}
                {" " +
                  tr(
                    "в любом сеансе. Введите название, IP, группу или тег. Стрелки меняют выбор, Enter или двойной щелчок открывают сервер. Карандаш и",
                  ) +
                  " "}
                {cmd}
                {tr("+E открывают редактор. Для остальных действий нажмите") + " "}
                {cmd}+Enter.
              </p>
              <p>
                <b>{tr("Фильтры.")}</b>
                {" " + tr("Попробуйте") + " "}
                <code>@root #prod :2222</code>, <code>group:"Home Lab"</code>, <code>os:ubuntu</code>,{" "}
                <code>is:favorite</code>, <code>is:key</code>
                {" " + tr("или")} <code>is:password</code>
                {tr(". Маска") + " "}
                <code>*</code>
                {" " + tr("заменяет любое число символов,")} <code>?</code>
                {" " + tr("— один символ. Например,") + " "}
                <code>host:*.example.test -#dev</code>
                {" " + tr("исключит хосты с тегом dev. Введите") + " "}
                <code>&gt;</code>
                {tr(", чтобы найти команду или сеанс.")}
              </p>
              <p>
                <b>{tr("Новый адрес.")}</b>
                {" " + tr("Введите") + " "}
                <code>user@server.example:2222</code>
                {" " + tr("или")} <code>ssh -p 2222 user@server.example</code>
                {tr(
                  ". Для разового входа оставьте «Сохранить в хостах» выключенным. Пароль вводится в отдельном поле.",
                )}
              </p>
              <p>
                <b>{tr("Первый вход.")}</b>
                {" " + tr("Сверьте отпечаток ключа с администратором сервера до ввода пароля.")}
              </p>
              <p>
                <b>{tr("Значок системы.")}</b>
                {" " +
                  tr(
                    "После успешного входа termium автоматически определит ОС, если сервер предоставляет эти сведения. Это работает и для старых профилей. Повторить проверку можно через меню хоста.",
                  )}
              </p>
              <p>
                <b>{tr("Сеансы.")}</b>
                {" " +
                  tr(
                    "Сверху нажмите «Терминал» или «SFTP», чтобы открыть отдельную вкладку или перейти в уже открытую. Значок в правом нижнем углу логотипа ОС показывает тип сеанса. Закрытие одной вкладки сохраняет другую.",
                  )}
              </p>
              <p>
                <b>{tr("Ключи.")}</b>
                {" " +
                  tr(
                    "Импортируйте приватный ключ OpenSSH или создайте Ed25519 в разделе «Ключи». Скопируйте публичную часть для сервера. В редакторе хоста выберите «SSH-ключ», затем нужное имя из библиотеки. Один ключ можно использовать для нескольких хостов. При включённой синхронизации библиотека входит в зашифрованную копию.",
                  )}
              </p>
              <p>
                <b>{tr("Кодовая фраза.")}</b>
                {" " +
                  tr(
                    "Включите защиту при создании или импорте ключа. Для ключа из библиотеки откройте его карточку и нажмите «Задать фразу» или «Сменить фразу». При смене потребуется текущая фраза. Публичный ключ на серверах останется прежним.",
                  )}
              </p>
              <p>
                <b>{tr("Экспорт ключа.")}</b>
                {" " +
                  tr(
                    "Нажмите «Экспортировать приватный ключ» в карточке и выберите новое имя файла. Храните его в надёжном месте и никому не передавайте. Для доступа к серверу администратору достаточно публичной части.",
                  )}
              </p>
              <p>
                <b>{tr("Подсветка.")}</b>
                {" " +
                  tr(
                    "В разделе «Терминал» откройте «Подсветка». Нажмите на название правила, чтобы изменить слова. Для нового правила укажите фразы по одной на строку или выражение RE2, например",
                  ) +
                  " "}
                <code>HTTP [45][0-9]{"{2}"}</code>
                {tr(
                  ". Перетащите правило выше, чтобы дать ему приоритет. Свой текст для проверки не сохраняется.",
                )}
              </p>
              <p>
                <b>{tr("Оформление.")}</b>
                {" " +
                  tr(
                    "В разделе «Тема» создайте тему приложения и выберите для неё палитру терминала по умолчанию. Раздел «Терминал» позволяет создать отдельную палитру с цветами ANSI, выбрать шрифт и изменить цвет каждого правила.",
                  )}
              </p>
              <p>
                <b>{tr("Терминал.")}</b>
                {" " +
                  tr(
                    "Внизу слева выберите режим управления. В классическом режиме выделение копирует, правая кнопка мыши вставляет. В адаптированном используйте Ctrl+C и Ctrl+V. Кнопки справа внизу всегда отправляют сочетания в сеанс. Чтобы выделить текст в программе, которая сама обрабатывает мышь, удерживайте Shift.",
                  )}
              </p>
              <p>
                <b>SFTP.</b>
                {" " +
                  tr(
                    "Выберите SFTP в поиске или в открытом сеансе. Shift+Enter запускает второй протокол в поиске. По умолчанию слева открыт компьютер, справа — сервер. Кнопка между панелями меняет их местами. Нажмите на свободную часть строки пути или",
                  ) +
                  " "}
                {cmd}
                {tr(
                  "+L в панели и введите адрес папки. Enter откроет её, Esc отменит ввод. Кнопка справа от пути копирует адрес открытой папки.",
                )}
              </p>
              <p>
                <b>{tr("Между серверами.")}</b>
                {" " +
                  tr(
                    "Нажмите «Этот компьютер» и выберите второй хост или введите user@host. Чтобы вернуться к локальным файлам, выберите «Этот компьютер» в том же меню. Для копирования перетащите файлы на соседнюю панель или на нужную папку в ней.",
                  )}
                {cmd}
                {" " + tr("добавляет файлы к выделению, Shift выделяет диапазон,") + " "}
                {cmd}
                {tr("+A выбирает все видимые файлы.")}
              </p>
              <p>
                <b>{tr("Действия с файлами.")}</b>
                {" " +
                  tr(
                    "Нажмите правую кнопку мыши на файле, папке, выделении или свободном месте панели. F2 переименовывает,",
                  ) +
                  " "}
                {cmd}
                {tr("+Shift+N создаёт папку. Для перемещения на том же сервере используйте") + " "}
                {cmd}
                {tr("+X и") + " "}
                {cmd}
                {tr("+V или перетащите выделение на папку в той же панели.")}
              </p>
              <p>
                <b>{tr("Совпадение имён.")}</b>
                {" " +
                  tr(
                    "Если у файлов совпадут имя и размер, termium прочитает оба файла и сравнит хеши. Можно заменить файл, сохранить оба, пропустить или отменить передачу. Формат номера копии выбирается в разделе SFTP.",
                  )}
              </p>
              {!mac && (
                <p>
                  <b>{tr("Проводник Windows.")}</b>
                  {" " +
                    tr(
                      "Перетащите файлы из Проводника на нужную панель или обратно. Можно также копировать файлы через Ctrl+C и Ctrl+V. Оставьте сеанс открытым до завершения передачи. При перетаскивании наружу вопросы о замене задаёт Проводник. Для проверки хешей в termium используйте «Копировать в папку…» или «Скачать в…».",
                    )}
                </p>
              )}
              <p>
                <b>{tr("Редактирование.")}</b>
                {" " +
                  tr(
                    "Дважды щёлкните по файлу сервера. Сохраните локальную копию в редакторе и нажмите «Сохранить на сервер». Если за это время исходный файл изменился, termium оставит обе версии. Сохранённые локальные копии доступны в настройках SFTP.",
                  )}
              </p>
              <p>
                <b>{tr("Локальный терминал.")}</b>
                {" " + tr("Нажмите") + " "}
                {s.localShortcut}
                {tr(", чтобы открыть оболочку на этом компьютере.")}
              </p>
            </div>
          </Group>
          <Group title="termium Cloud">
            <div className="pref-prose">
              <p>
                {tr(
                  "SSH и SFTP доступны без аккаунта. Синхронизация включается отдельно. Пароль шифрования вводится только в приложении и должен совпадать на всех устройствах.",
                )}
              </p>
            </div>
          </Group>
        </>
      );
    case "changelog":
      return (
        <Group title={"termium " + version}>
          <div className="pref-prose">
            <p>
              {tr(
                "Язык интерфейса определяется автоматически. Изменить его можно в разделе «Основные».",
              )}
            </p>
            <p>
              {tr(
                "В разделе «О приложении» можно проверить обновления и скачать выбранную версию с GitHub.",
              )}
            </p>
            <h2>termium 0.10.2</h2>
            <p>
              {tr(
                "В файлах боковые кнопки мыши и Alt со стрелками влево и вправо листают историю своей панели. Backspace открывает родительский каталог. Передачи и правки отображаются в одной строке под списками файлов.",
              )}
            </p>
            <p>
              {tr(
                "Ctrl+R больше не перезагружает окно. В терминале он ищет команды в истории оболочки.",
              )}
            </p>
            <h2>termium 0.10.1</h2>
            <p>
              {tr(
                "Завершённые сеансы остаются в боковой панели и выделяются серым. Можно перечитать вывод терминала и убрать вкладку без подтверждения. Выход из оболочки не закрывает SFTP.",
              )}
            </p>
            <h2>termium 0.10.0</h2>
            <p>
              {tr(
                "В терминале можно подсвечивать IPv4, IPv6, MAC, свои слова и выражения RE2. Правила применяются сверху вниз. Цвета сохраняются для каждой палитры.",
              )}
            </p>
            <p>
              {tr(
                "Добавлены редакторы тем приложения и терминала, выбор шрифта с поиском и предпросмотр.",
              )}
            </p>
            <h2>termium 0.9.1</h2>
            <p>
              {tr(
                "В разделах «Предложить функцию» и «Сообщить об ошибке» появилась ссылка на Telegram разработчика. Текст обращения вы отправляете сами.",
              )}
            </p>
            <h2>termium 0.9.0</h2>
            <p>
              {tr(
                "Исправлено зависание при перетаскивании локальных файлов в Проводник. Прогресс и кнопку «Остановить» теперь видно и при передаче файлов с сервера в Проводник.",
              )}
            </p>
            <p>
              {tr(
                "При совпадении имён termium позволяет заменить, пропустить или сохранить оба файла. Совпадение содержимого отмечается отдельно. Формат номера копии можно выбрать в настройках SFTP.",
              )}
            </p>
            <h2>termium 0.8.0</h2>
            <p>
              {tr(
                "Теперь можно задать кодовую фразу новому или сохранённому SSH-ключу. Перед импортом видны алгоритм, отпечаток и наличие защиты.",
              )}
            </p>
            <p>
              {tr(
                "Приватный ключ можно сохранить в файл OpenSSH. Если у ключа ещё нет кодовой фразы, termium предложит защитить экспортируемую копию.",
              )}
            </p>
            <h2>termium 0.7.0</h2>
            <p>
              {tr(
                "SSH и SFTP открываются в отдельных вкладках. Повторное нажатие в верхней панели возвращает к прежнему сеансу. На значке ОС видно, где терминал и где файлы.",
              )}
            </p>
            <p>
              {tr(
                "Раздел «Ключи» хранит именованные ключи OpenSSH. Импортируйте файл или создайте Ed25519, назначьте его нескольким хостам и синхронизируйте вместе с профилями. Локальные файлы ключей без сохранённой копии остаются на устройстве.",
              )}
            </p>
            <p>
              {tr(
                "Автоопределение ОС запускается сразу после входа, до открытия терминала или каталога. Проверка работает и при ограничении в один канал SSH.",
              )}
            </p>
            <h2>termium 0.6.0</h2>
            <p>
              {tr(
                "Переключайте управление внизу терминала. В классическом режиме выделение копирует текст, а правая кнопка его вставляет. В адаптированном работают Ctrl+C и Ctrl+V. Отправить эти сочетания в сеанс можно кнопками на той же панели.",
              )}
            </p>
            <p>
              {tr(
                "В меню файлов появились переименование, перемещение и создание папок. На Windows можно перетаскивать и копировать файлы между SFTP и Проводником.",
              )}
            </p>
            <p>
              {tr(
                "Значки ОС теперь определяются и для ранее добавленных хостов. Обновить их можно в меню хоста или в настройках терминала.",
              )}
            </p>
            <h2>termium 0.5.0</h2>
            <p>
              {tr(
                "Копируйте файлы между двумя серверами в одной вкладке SFTP. Добавлены групповое выделение, перетаскивание в папки, прогресс и отмена. Двойной щелчок открывает локальную копию файла. После сохранения termium предложит загрузить правки обратно.",
              )}
            </p>
            <h2>termium 0.3.2</h2>
            <p>
              {tr(
                "Новое название приложения — termium. Хосты, ключи и настройки сохраняются при обновлении.",
              )}
            </p>
            <h2>termium 0.3.1</h2>
            <p>
              {tr(
                "При первом подключении termium определяет операционную систему. Ищите хосты по названию системы или фильтру",
              ) + " "}
              <code>os:debian</code>.
            </p>
            <p>
              {tr(
                "В SFTP компьютер открывается слева, сервер справа. Стрелки между панелями меняют их местами. Нажмите на свободное место в строке пути или {0}+L, чтобы ввести адрес папки. Кнопка копирования сохраняет полный путь в буфер обмена.",
                cmd,
              )}
            </p>
            <h2>termium 0.3.0</h2>
            <p>
              {tr(
                "Главный экран теперь открывается с поиском серверов. Фильтруйте по пользователю, адресу, группе и тегам. Введите знак > для поиска команд и сеансов.",
              )}
            </p>
            <p>
              {tr(
                "Навигация и сеансы переехали на боковую панель. Внизу видны аккаунт и состояние облака. Сочетание {0} открывает поиск поверх терминала и файлов.",
                s.quickShortcut,
              )}
            </p>
            <p>
              {tr(
                "Обновлены редактор хостов, проверка отпечатка, настройки и файловая панель SFTP. Пароли и ключи остаются в вашем зашифрованном хранилище.",
              )}
            </p>
            <p>
              {tr(
                "Чтобы открыть результат, нажмите Enter. Чтобы изменить хост, нажмите {0}+E. Остальные действия доступны через {1}+Enter.",
                cmd,
                cmd,
              )}
            </p>
            <p>{tr("Размер интерфейса и тему приложения можно выбрать в разделе «Тема».")}</p>
          </div>
        </Group>
      );
    case "beta":
      return (
        <Group title={sections.beta}>
          <div className="pref-prose">
            <p>
              {tr("Установлена") + " "}
              {version.includes("-") ? tr("предварительная") : tr("стабильная")}
              {" " + tr("сборка termium")} {version}.
            </p>
            <p>
              {tr(
                "Обновления устанавливаются вручную. Автоматическая подписка на бета-версии в этой сборке недоступна.",
              )}
            </p>
          </div>
        </Group>
      );
    case "feature":
    case "bug":
      return (
        <Group title={sections[page]}>
          <Feedback key={page} bug={page === "bug"} />
        </Group>
      );
    case "about":
      return (
        <>
          <div className="pref-brand">
            <img src="/termium.svg" alt="" width="58" />
            <div>
              <strong>termium</strong>
              <small>{tr("Версия {0} · {1}", version, buildPlatform())}</small>
            </div>
          </div>
          <Group>
            <ReleaseSettings />
          </Group>
          <FontNotices />
        </>
      );
    default:
      return null;
  }
}

const otherFields: Record<string, (keyof Settings)[]> = {
  general: ["confirmClose", "compactSidebar", "uiSize"],
  appearance: ["theme", "uiSize"],
  shortcuts: keys(shortcuts),
  sftp: ["showHidden", "sftpLeft", "transferSound", "duplicateStyle", "fileEditor"],
  logs: ["logHistory"],
};
const resetFields: Record<string, (keyof Settings)[]> = {
  ...otherFields,
  terminal: keys(defaults).filter(
    (key) =>
      !["snippets", "appThemes", "customPalettes"].includes(key) &&
      !Object.values(otherFields).flat().includes(key),
  ),
};

function sectionDefaults(section: string, s: Settings) {
  const fields = resetFields[section];
  if (!fields) return;
  const patch: Partial<Settings> = Object.fromEntries(fields.map((key) => [key, defaults[key]]));
  if (section === "terminal") {
    const palette = appTheme(s).palette;
    patch.palette = palette;
    // A section reset keeps user-created themes and rules, including colours on other palettes.
    const custom = s.highlightRules.filter((r) => isUserId(r.id));
    const builtin = standardRules().map((r) => ({
      ...r,
      colors: s.highlightRules.find((item) => item.id === r.id)?.colors ?? {},
    }));
    patch.highlightRules = resetColors([...custom, ...builtin], palette);
  } else if (section === "appearance" && s.palette === appTheme(s).palette) {
    patch.palette = appTheme(defaults).palette;
  }
  return patch;
}

export function SettingsPage({
  account,
  settings,
  update,
  close,
  initialSection,
  refreshSystems,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, open] = useState(initialSection);
  const [folderError, setFolderError] = useState("");
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close?.();
  }, []);
  useLayoutEffect(() => {
    open(initialSection);
  }, [initialSection]);
  const section = Object.hasOwn(sections, page) ? (page as keyof typeof sections) : "account";
  const change = (patch: Partial<Settings>) => update({ ...settings, ...patch });
  const reset = sectionDefaults(section, settings);
  return (
    <dialog
      ref={dialog}
      className="settings-page"
      aria-label={tr("Настройки")}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.currentTarget === e.target) close();
      }}
    >
      <header className="pref-header">
        <h1>{tr("Настройки")}</h1>
        <h2>{section === "account" ? tr("Аккаунт и облако") : sections[section]}</h2>
        <button
          className="icon"
          aria-label={tr("Закрыть настройки")}
          title={tr("Закрыть настройки · Esc")}
          onClick={close}
        >
          <X />
        </button>
      </header>
      <nav className="pref-nav" aria-label={tr("Разделы настроек")}>
        {keys(sections).map((id) => {
          const Icon = sectionIcons[id];
          return (
            <button
              key={id}
              aria-label={sections[id]}
              title={sections[id]}
              data-section={id}
              aria-current={section === id ? "page" : undefined}
              onClick={() => open(id)}
            >
              <Icon />
              <span>{sections[id]}</span>
              {id === "about" && <small>{version}</small>}
            </button>
          );
        })}
      </nav>
      <main className="pref-scroll" key={section} aria-label={sections[section]}>
        <div className="pref-content">
          {section === "account" && account}
          {section === "general" && (
            <Group title={tr("Хранилище и сеансы")}>
              <Language />
              <Toggle
                label={tr("Компактная боковая панель")}
                hint={tr("Показывать только значки разделов в хранилище.")}
                value={settings.compactSidebar}
                change={(compactSidebar) => change({ compactSidebar })}
              />
              <Toggle
                label={tr("Подтверждать закрытие вкладки")}
                hint={tr("Спрашивать перед завершением сеанса.")}
                value={settings.confirmClose}
                change={(confirmClose) => change({ confirmClose })}
              />
              <Choice
                label={tr("Размер интерфейса")}
                value={settings.uiSize}
                values={uiSizes}
                describe={sizeLabel}
                change={(uiSize) => change({ uiSize })}
              />
            </Group>
          )}
          {section === "sftp" && (
            <>
              <Group title="SFTP">
                <Toggle
                  label={tr("Панель сервера слева")}
                  hint={tr(
                    "По умолчанию компьютер слева, сервер справа. Порядок сохраняется для всех сеансов.",
                  )}
                  value={settings.sftpLeft}
                  change={(sftpLeft) => change({ sftpLeft })}
                />
                <Toggle
                  label={tr("Показывать скрытые файлы")}
                  hint={tr("Включая файлы и папки, имена которых начинаются с точки.")}
                  value={settings.showHidden}
                  change={(showHidden) => change({ showHidden })}
                />
                <Toggle
                  label={tr("Звук успешной передачи")}
                  hint={tr(
                    "Один короткий сигнал после копирования всей группы или сохранения правок на сервере.",
                  )}
                  value={settings.transferSound}
                  change={(transferSound) => {
                    change({ transferSound });
                    if (transferSound) {
                      prepareSound(true);
                      playSuccess(true);
                    }
                  }}
                />
              </Group>
              <Group title={tr("Дубликаты файлов")}>
                <Choice
                  label={tr("Имена копий")}
                  value={settings.duplicateStyle}
                  values={["parentheses", "underscore"] as const}
                  describe={(item) => (item === "parentheses" ? tr("Файл (1).txt") : tr("Файл_1.txt"))}
                  change={(duplicateStyle) => change({ duplicateStyle })}
                />
                <p>
                  {tr(
                    "При совпадении имён termium предложит замену или сохранение обоих файлов. Если выбрать «Сохранить оба», копия получит первый свободный номер.",
                  )}
                  {settings.duplicateStyle === "parentheses"
                    ? " " + tr("Например, Файл (1).txt, Файл (2).txt.")
                    : " " + tr("Например, Файл_1.txt, Файл_2.txt.")}
                </p>
              </Group>
              <Group title={tr("Быстрое открытие")}>
                <Choice
                  label={tr("Редактор")}
                  value={settings.fileEditor}
                  values={["system", "code", "folder"] as const}
                  describe={(item) =>
                    ({
                      system: mac ? "TextEdit" : tr("Блокнот"),
                      code: "Visual Studio Code",
                      folder: tr("Показать в папке"),
                    })[item]
                  }
                  change={(fileEditor) => change({ fileEditor })}
                />
                <p>
                  {tr(
                    "Двойной щелчок или F4 скачивает локальную копию. Для двоичных файлов открывается папка. Загрузка правок на сервер требует подтверждения.",
                  )}
                </p>
                <div className="pref-row">
                  <span>
                    {tr("Локальные копии")}
                    <small>
                      {tr("Изменённые файлы, которые вы не отправили, остаются на этом устройстве.")}
                    </small>
                  </span>
                  <button
                    className="secondary"
                    onClick={() => {
                      setFolderError("");
                      void invoke("reveal_edit", { id: null, editId: null }).catch((e) =>
                        setFolderError(String(e)),
                      );
                    }}
                  >
                    <FolderOpen />
                    {tr("Открыть папку")}
                  </button>
                </div>
                {folderError && <p role="alert">{folderError}</p>}
              </Group>
            </>
          )}
          {section === "logs" && (
            <Group title={tr("Журнал подключений")}>
              <Toggle
                label={tr("Вести историю подключений")}
                hint={tr("Запоминать открытые хосты до выхода из приложения.")}
                value={settings.logHistory}
                change={(logHistory) => change({ logHistory })}
              />
            </Group>
          )}
          {section === "appearance" && <Appearance s={settings} change={change} />}
          {section === "terminal" && (
            <TerminalSettings s={settings} change={change} refreshSystems={refreshSystems} />
          )}
          {section === "shortcuts" && <Shortcuts s={settings} change={change} />}
          <Help page={section} s={settings} />
          {reset && (
            <button
              className="pref-reset"
              disabled={keys(reset).every(
                (key) => JSON.stringify(settings[key]) === JSON.stringify(reset[key]),
              )}
              onClick={() => change(reset)}
            >
              <RotateCcw />
              {tr("Сбросить настройки раздела")}
            </button>
          )}
        </div>
      </main>
    </dialog>
  );
}
