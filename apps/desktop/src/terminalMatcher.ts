import ipaddr from "ipaddr.js";
import type { Settings } from "./model";
import { terminalPalette } from "./themes";
import { compilePattern, ruleInk, wordsOf, type HighlightRule } from "./highlightRules";

export type Span = { start: number; end: number; color: string; id: string };
type Range = { start: number; end: number };
type Addresses = { ipv4: Range[]; ipv6: Range[]; mac: Range[] };
const letter = /[\p{L}\p{N}\p{M}_]/u;
const digits = /(?:\d{1,3}\.){3}\d{1,3}/g;
const ipv6Token = /[0-9a-f:.]+(?:%[0-9a-z_-]+(?:\.[0-9a-z_-]+)*)?/gi;
const macToken =
  /(?:[a-f0-9]{2}([:-]))(?:[a-f0-9]{2}\1){4}[a-f0-9]{2}|(?:[a-f0-9]{4}\.){2}[a-f0-9]{4}/gi;

// Do not accept substrings of malformed addresses or identifiers.
function identifierAt(text: string, i: number) {
  if (i < 0 || i >= text.length) return false;
  const code = text.charCodeAt(i);
  if (code >= 0xdc00 && code <= 0xdfff && i > 0) i--;
  return letter.test(String.fromCodePoint(text.codePointAt(i)!));
}
function isolated(text: string, start: number, end: number) {
  return !identifierAt(text, start - 1) && !identifierAt(text, end);
}

// The interface is an OS identifier, not part of the numeric address. It can
// include VLAN dots and hyphens, which the library's zone parser rejects.
function validIPv6(token: string) {
  const address = token.split("%", 1)[0]!;
  if (address.length > 45 || address.includes(":::")) return false;
  const tail = address.slice(address.lastIndexOf(":") + 1);
  if (address.includes(".") && !ipaddr.IPv4.isValidFourPartDecimal(tail)) return false;
  return ipaddr.IPv6.isValid(address);
}

function addresses(text: string): Addresses {
  const result: Addresses = { ipv4: [], ipv6: [], mac: [] };
  if (text.includes(":")) {
    for (const hit of text.matchAll(ipv6Token)) {
      if (hit[0].length > 110 || hit[0].indexOf(":") === hit[0].lastIndexOf(":")) continue;
      let start = hit.index;
      let token = hit[0].replace(/\.$/, "");
      // Accept key:value and the trailing colon in ping or ssh diagnostics.
      if (
        token.startsWith(":") &&
        !token.startsWith("::") &&
        start > 0 &&
        identifierAt(text, start - 1)
      ) {
        token = token.slice(1);
        start++;
      }
      if (token.endsWith(":") && !token.endsWith("::") && /\s/.test(text[start + token.length] ?? ""))
        token = token.slice(0, -1);
      const end = start + token.length;
      if (!isolated(text, start, end) || !validIPv6(token)) continue;
      result.ipv6.push({ start, end });
    }
  }
  if (text.includes(".")) {
    for (const m of text.matchAll(digits)) {
      const start = m.index,
        end = start + m[0].length;
      if (
        !isolated(text, start, end) ||
        text[start - 1] === "." ||
        (text[end] === "." && identifierAt(text, end + 1)) ||
        !ipaddr.IPv4.isValidFourPartDecimal(m[0])
      )
        continue;
      // The dotted tail of an IPv4-mapped IPv6 address belongs to the IPv6 rule.
      if (result.ipv6.some((v) => start >= v.start && end <= v.end)) continue;
      result.ipv4.push({ start, end });
    }
  }
  for (const m of text.matchAll(macToken)) {
    const start = m.index,
      end = start + m[0].length;
    if (
      !isolated(text, start, end) ||
      /[:-]/.test(text[start - 1] ?? "") ||
      /[:-]/.test(text[end] ?? "")
    )
      continue;
    result.mac.push({ start, end });
  }
  return result;
}

const maxSpans = 192;
type Search = (text: string, add: (start: number, end: number) => void) => void;
function compileSearch(r: HighlightRule): Search | null {
  if (r.kind === "words") {
    const terms = wordsOf(r)
      .filter((w) => !r.excluded.includes(w))
      .sort((a, b) => b.length - a.length);
    if (!terms.length) return null;
    // User words are literals, even when they contain regexp punctuation.
    const literals = terms.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    // Match the ending boundary inside the expression so a shorter alias
    // can still match when a longer phrase ends partway through a word.
    const re = new RegExp(
      r.whole ? "(" + literals + ")(?!" + letter.source + ")" : literals,
      r.sensitive ? "gu" : "giu",
    );
    return (text, add) => {
      let count = 0;
      for (const m of text.matchAll(re)) {
        const end = m.index + m[0].length;
        if (r.whole && identifierAt(text, m.index - 1)) continue;
        add(m.index, end);
        if (++count >= maxSpans) break;
      }
    };
  }
  if (r.kind === "regex") {
    const pattern = compilePattern(r);
    return (text, add) => {
      const m = pattern.matcher(text);
      let count = 0;
      while (count++ < maxSpans && m.find()) {
        if (m.end() > m.start()) add(m.start(), m.end());
      }
    };
  }
  return null;
}

type Style = Pick<Settings, "highlightRules" | "palette" | "customPalettes" | "highlight">;
export function makeMatcher(s: Style) {
  const palette = terminalPalette(s);
  const compiled = s.highlight
    ? s.highlightRules
        .filter((r) => r.enabled)
        .map((rule) => ({
          rule,
          search: compileSearch(rule),
          color: ruleInk(rule, s.palette, palette),
        }))
    : [];
  return (text: string): Span[] => {
    if (!text || !compiled.length) return [];
    const spans: Span[] = [];
    const occupied = new Uint8Array(text.length);
    let ips: Addresses | undefined;
    // Keep an entire match from the highest-priority rule. Never leave a
    // lower-priority word half-coloured on either side of an overlap.
    for (const { rule, search, color } of compiled) {
      if (spans.length >= maxSpans) break;
      const add = (start: number, end: number) => {
        if (start >= end || spans.length >= maxSpans) return;
        for (let i = start; i < end; i++) if (occupied[i]) return;
        occupied.fill(1, start, end);
        spans.push({ start, end, color, id: rule.id });
      };
      if (search) search(text, add);
      else if (rule.kind !== "words" && rule.kind !== "regex") {
        ips ??= addresses(text);
        for (const v of ips[rule.kind]) add(v.start, v.end);
      }
    }
    return spans.sort((a, b) => a.start - b.start);
  };
}
