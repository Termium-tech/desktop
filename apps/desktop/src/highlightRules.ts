import { tr } from "./i18n";
import { RE2JS } from "re2js";
import {
  availablePalette,
  isHex,
  isUserId,
  validName,
  type CustomPalette,
  type Palette,
  type PaletteId,
} from "./themes";

export type RuleKind = "words" | "regex" | "ipv4" | "ipv6" | "mac";
export type HighlightRule = {
  id: string;
  kind: RuleKind;
  name: string;
  // One literal per line, or one RE2 expression without delimiters.
  pattern: string;
  enabled: boolean;
  sensitive: boolean;
  whole: boolean;
  excluded: string[];
  colors: Record<string, string>;
};
export const maxCustomRules = 32;
export const maxPattern = 256;
export const maxWords = 24;

export function makeRule(id: string, name: string, kind: RuleKind, pattern = ""): HighlightRule {
  return {
    id,
    name,
    kind,
    pattern,
    enabled: true,
    sensitive: false,
    whole: true,
    excluded: [],
    colors: {},
  };
}
export function standardRules(): HighlightRule[] {
  return [
    makeRule("error", "Error", "words", "error\nerr\nfailed\nfailure\nfatal\ncritical\npanic\ndenied"),
    makeRule("warning", "Warning", "words", "warning\nwarn\ntimeout\ndeprecated"),
    makeRule("ok", "OK", "words", "ok\nsuccess\nsuccessful\npassed\nready"),
    makeRule("info", "Info", "words", "info\nnotice"),
    makeRule("debug", "Debug", "words", "debug\ntrace"),
    makeRule("ipv4", "IPv4", "ipv4"),
    makeRule("ipv6", "IPv6", "ipv6"),
    makeRule("mac", "MAC", "mac"),
  ];
}
export const wordsOf = (rule: HighlightRule) =>
  rule.pattern
    .split("\n")
    .map((x) => x.trim())
    .filter(Boolean);
export const isAddress = (rule: HighlightRule) => rule.kind !== "regex" && rule.kind !== "words";

export function compilePattern(rule: HighlightRule) {
  return RE2JS.compile(rule.pattern, rule.sensitive ? 0 : RE2JS.CASE_INSENSITIVE);
}

export function ruleIssue(rule: HighlightRule) {
  if (
    typeof rule.pattern !== "string" ||
    /[\p{Cf}\p{Zl}\p{Zp}\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(rule.pattern)
  )
    return tr("Уберите управляющие символы.");
  if (rule.kind === "words") {
    const words = wordsOf(rule);
    if (!words.length) return tr("Укажите хотя бы одно слово или фразу.");
    if (rule.pattern.length > 2048 || words.length > maxWords || words.some((w) => w.length > 96))
      return tr("До 24 фраз, каждая не длиннее 96 символов.");
    if (new Set(words.map((w) => (rule.sensitive ? w : w.toLowerCase()))).size !== words.length)
      return tr("Уберите повторяющиеся слова.");
  } else if (rule.kind === "regex") {
    if (!rule.pattern.trim()) return tr("Введите регулярное выражение.");
    if (rule.pattern.length > maxPattern || rule.pattern.includes("\n"))
      return tr("Одна строка до 256 символов.");
    try {
      const re = compilePattern(rule);
      if (re.programSize() > 1024) return tr("Слишком сложное выражение. Сократите число повторений.");
      if (re.test("") || /^(?:\\[bBAz]|\^|\$)+$/.test(rule.pattern))
        return tr("Шаблон должен выделять хотя бы один символ.");
    } catch {
      return tr(
        "Некорректное выражение RE2. Проверьте скобки и экранирование. Просмотр вперёд и обратные ссылки не поддерживаются.",
      );
    }
  }
  return "";
}

export function validRule(
  raw: unknown,
  base: HighlightRule | undefined,
  palettes: CustomPalette[],
): HighlightRule | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as HighlightRule;
  if (!base && (!isUserId(r.id) || !validName(r.name) || !["words", "regex"].includes(r.kind)))
    return null;
  if (base && r.kind !== base.kind) return null;
  const rule = makeRule(r.id, base?.name ?? r.name, r.kind, isAddress(r) ? "" : r.pattern);
  rule.sensitive = r.sensitive === true;
  rule.enabled = r.enabled !== false;
  rule.whole = r.whole !== false;
  if (typeof r.pattern !== "string" || r.pattern.length > 2048 || ruleIssue(rule)) return null;
  if (rule.kind === "words" && Array.isArray(r.excluded)) {
    rule.excluded = wordsOf(rule).filter((word) => r.excluded.includes(word));
  }
  if (r.colors && typeof r.colors === "object") {
    for (const [id, color] of Object.entries(r.colors)) {
      if (availablePalette(id, palettes) && isHex(color)) rule.colors[id] = color;
    }
  }
  return rule;
}

const legacyColors: Record<string, string> = {
  Error: "#f35d5d",
  Warning: "#ffcb00",
  OK: "#83d251",
  Info: "#2092f4",
  Debug: "#8886fe",
  "IP & MAC": "#d1519a",
};
// 0.9 persisted its disabled default even for users who never opened these settings.
// Migrate that stock profile once. A changed palette entry or an explicit new switch wins.
export function stockLegacyHighlights(raw: Record<string, unknown>) {
  const old = raw.keywordColors;
  if (raw.highlightRules !== undefined || raw.highlight !== false || !old || typeof old !== "object")
    return false;
  return Object.entries(legacyColors).every(
    ([name, color]) => (old as Record<string, unknown>)[name] === color,
  );
}

export function loadRules(raw: Record<string, unknown>, palette: PaletteId, custom: CustomPalette[]) {
  const standard = standardRules();
  if (!Array.isArray(raw.highlightRules)) {
    // 0.9 stored one colour for all three kinds of address.
    const old = raw.keywordColors as Record<string, unknown> | undefined;
    for (const r of standard) {
      const name = isAddress(r) ? "IP & MAC" : r.name;
      const color = old?.[name];
      if (isHex(color) && color !== legacyColors[name]) r.colors[palette] = color;
    }
    return standard;
  }
  const validated: HighlightRule[] = [];
  let added = 0;
  for (const item of raw.highlightRules.slice(0, standard.length + maxCustomRules)) {
    if (!item || typeof item !== "object" || validated.some((r) => r.id === item.id)) continue;
    const base = standard.find((r) => r.id === item.id);
    if (!base && added >= maxCustomRules) continue;
    const rule = validRule(item, base, custom);
    if (rule) {
      validated.push(rule);
      if (!base) added++;
    }
  }
  return [...validated, ...standard.filter((d) => !validated.some((r) => r.id === d.id))];
}

export function resetColors(rules: HighlightRule[], palette: PaletteId) {
  return rules.map((rule) => {
    if (!rule.colors[palette]) return rule;
    const colors = { ...rule.colors };
    delete colors[palette];
    return { ...rule, colors };
  });
}
// Preserve named rules and other palettes when returning to the shipped set.
export function restoredRules(rules: HighlightRule[], palette: PaletteId) {
  const builtins = standardRules().map((rule) => ({
    ...rule,
    colors: rules.find((r) => r.id === rule.id)?.colors ?? {},
  }));
  const custom = rules.filter((r) => isUserId(r.id)).map((r) => ({ ...r, enabled: false }));
  return [...resetColors(builtins, palette), ...custom];
}
export function moveRule(rules: HighlightRule[], from: number, to: number) {
  if (from < 0 || to < 0 || from >= rules.length || to >= rules.length || from === to) return rules;
  const updated = rules.slice();
  updated.splice(to, 0, updated.splice(from, 1)[0]!);
  return updated;
}

export function luminance(hex: string) {
  const linear = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722;
}
export function contrast(a: string, b: string) {
  const x = luminance(a),
    y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
export function mix(a: string, b: string, amount: number) {
  return (
    "#" +
    [1, 3, 5]
      .map((i) =>
        Math.round(
          parseInt(a.slice(i, i + 2), 16) * (1 - amount) + parseInt(b.slice(i, i + 2), 16) * amount,
        )
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
export function defaultInk(rule: HighlightRule, c: Palette) {
  const colors: Record<string, string> = {
    error: c.red,
    warning: c.yellow,
    ok: c.green,
    info: c.blue,
    debug: c.magenta,
    ipv4: c.cyan,
    ipv6: mix(c.magenta, c.red, 0.42),
    mac: mix(c.yellow, c.red, 0.5),
  };
  const color = colors[rule.id] ?? c.cursor;
  const target = luminance(c.background) < 0.18 ? "#ffffff" : "#000000";
  // Only adapt automatic colours. A user-picked accent is always used verbatim.
  for (let weight = 0; weight <= 10; weight++) {
    const ink = mix(color, target, weight / 10);
    if (contrast(ink, c.background) >= 4.5) return ink;
  }
  return target;
}
export function ruleInk(rule: HighlightRule, id: PaletteId, c: Palette) {
  return rule.colors[id] ?? defaultInk(rule, c);
}
export function ruleExample(r: HighlightRule) {
  switch (r.kind) {
    case "ipv4":
      return "192.0.2.14";
    case "ipv6":
      return "2001:db8::14";
    case "mac":
      return "00:1A:2B:3C:4D:5E";
    case "regex":
      return r.pattern;
    default:
      return (
        wordsOf(r)
          .filter((w) => !r.excluded.includes(w))
          .join(" · ") || tr("Все слова отключены")
      );
  }
}
