// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { makeMatcher } from "./terminalMatcher";
import { highlightViewport } from "./terminalHighlights";
import { defaults } from "./preferences";
import {
  makeRule,
  moveRule,
  resetColors,
  ruleInk,
  ruleIssue,
  standardRules,
  contrast,
} from "./highlightRules";
import { palettes } from "./themes";

function hits(text: string, rules = standardRules()) {
  const match = makeMatcher({ ...defaults, highlightRules: rules });
  return match(text).map((span) => [span.id, text.slice(span.start, span.end)]);
}

describe("network addresses", () => {
  it.each(["192.0.2.1", "0.0.0.0", "255.255.255.255", "203.0.113.8"])("IPv4 %s", (address) => {
    expect(hits("ssh://dev@" + address + ":22/")).toEqual([["ipv4", address]]);
  });
  it.each([
    "2001:db8:0:1:2:3:4:5",
    "2001:db8::8",
    "::1",
    "::",
    "FE80::aBc%eth0",
    "fe80::2%bond-0.123",
    "fe80::1%14",
    "::ffff:192.0.2.128",
    "2001:DB8:0:0:8:800:200C:417A",
  ])("IPv6 %s", (address) => {
    expect(hits("[" + address + "]:443")).toEqual([["ipv6", address]]);
    expect(hits("inet6 " + address + "/64")).toEqual([["ipv6", address]]);
  });
  it.each(["00:aa:cd:EF:42:78", "A0-00-16-3E-71-00", "0001.4200.00ef"])("MAC %s", (addr) =>
    expect(hits(addr)).toEqual([["mac", addr]]),
  );
  it.each([
    "a123.1.1.1",
    "999.1.1.1",
    "192.0.2.1.2",
    "127.1.01.4",
    "1100.10.0.1",
    "0.1.1.2a",
    "12:04:59",
    "ab:cd:ef",
    "2001:db8:::1",
    "2001:db8::45::7",
    "foo::bar",
    "aa:bb:cc-dd:ef:00",
    "abcde::4",
    "::ffff:192.168.01.23",
    "2001::1:2:3:4:5:6:7",
    "10:10:10.129",
  ])("does not mistake %s for an address", (text) => expect(hits(text)).toEqual([]));
  it("keeps neighbouring punctuation and separators outside the match", () => {
    expect(hits("node [::1]:22 → 192.0.2.4/32, 2001:db8::2.")).toEqual([
      ["ipv6", "::1"],
      ["ipv4", "192.0.2.4"],
      ["ipv6", "2001:db8::2"],
    ]);
  });
  it("does not highlight a mapped IPv4 fragment when IPv6 is disabled", () => {
    expect(
      hits(
        "::ffff:10.1.0.1",
        standardRules().filter((r) => r.id !== "ipv6"),
      ),
    ).toEqual([]);
  });
});

describe("custom highlights", () => {
  it("finds literals including punctuation, phrases and Cyrillic; honours case, whole words and individual switches", () => {
    const rule = makeRule("one", "Tags", "words", "C++\nготово\nfoo.bar\nbuild passed");
    const msg = "C++ ГОТОВО готово2 foo.bar foo1bar BUILD PASSED";
    expect(hits(msg, [rule])).toEqual([
      ["one", "C++"],
      ["one", "ГОТОВО"],
      ["one", "foo.bar"],
      ["one", "BUILD PASSED"],
    ]);
    expect(hits(msg, [{ ...rule, excluded: ["C++"], sensitive: true, whole: false }])).toEqual([
      ["one", "готово"],
      ["one", "foo.bar"],
    ]);
    expect(hits(msg, [{ ...rule, enabled: false }])).toEqual([]);
  });
  it("falls back to a shorter word when a longer phrase ends inside another word", () => {
    const rule = makeRule("one", "Tags", "words", "foo\nfoo bar\nмир");
    expect(hits("FOO bartender,ПриветМИР МИР.", [rule])).toEqual([
      ["one", "FOO"],
      ["one", "МИР"],
    ]);
  });
  it("limits the number of spans on extremely repetitive lines", () => {
    expect(hits("x".repeat(8192), [makeRule("one", "Tags", "regex", "x")])).toHaveLength(192);
  });
  it("uses the topmost whole match and supports RE2 patterns starting after an emoji", () => {
    const r = makeRule("one", "Errors", "regex", "error\\s+\\d{3}");
    const list = [...standardRules(), r];
    expect(hits("🌐 ERROR 504 + ok", list)).toEqual([
      ["error", "ERROR"],
      ["ok", "ok"],
    ]);
    expect(hits("🌐 ERROR 504 + ok", moveRule(list, list.length - 1, 0))).toEqual([
      ["one", "ERROR 504"],
      ["ok", "ok"],
    ]);
  });
  it.each(["[", "(?=abc)", "(ab)\\1", "^$", "\\b", ".*", "x{1001}", "a".repeat(257)])(
    "rejects invalid or empty pattern %s",
    (pattern) => {
      expect(ruleIssue(makeRule("a", "A", "regex", pattern))).toBeTruthy();
    },
  );
  it("keeps separate overrides for dark and light palettes", () => {
    const rule = { ...standardRules()[0]!, colors: { termium: "#cd5e32", paper: "#950400" } };
    const reset = resetColors([rule], "termium")[0]!;
    expect(ruleInk(reset, "termium", palettes.termium)).toBe(palettes.termium.red);
    expect(ruleInk(reset, "paper", palettes.paper)).toBe("#950400");
    for (const p of Object.values(palettes))
      for (const r of standardRules()) {
        expect(contrast(ruleInk(r, "termium", p), p.background)).toBeGreaterThanOrEqual(4.5);
      }
  });
});

function fakeTerminal(lines: string[], widths: number[][]) {
  const actions: Record<string, () => void> = {};
  const watch = (name: string) => (fn: () => void) => {
    actions[name] = fn;
    return { dispose: () => delete actions[name] };
  };
  const markers: { line: number; dispose: ReturnType<typeof vi.fn> }[] = [];
  const buffer = {
    viewportY: 0,
    baseY: 0,
    cursorY: 0,
    getLine: (y: number) =>
      y >= 0 && y < lines.length
        ? {
            length: widths[y]!.reduce((a, b) => a + b, 0),
            isWrapped: y > 0,
            translateToString: () => lines[y],
            getCell: (x: number) => {
              const list = Array.from(lines[y]!);
              let pos = 0;
              const i = widths[y]!.findIndex((w) => {
                const current = pos;
                pos += w;
                return current === x;
              });
              return { getChars: () => list[i], getWidth: () => widths[y]![i] };
            },
          }
        : undefined,
  };
  const decorated = vi.fn();
  const terminal = {
    rows: lines.length,
    buffer: { active: buffer, onBufferChange: watch("buffer") },
    onWriteParsed: watch("write"),
    onScroll: watch("scroll"),
    onResize: watch("resize"),
    registerMarker(line: number) {
      const marker = { line, dispose: vi.fn() };
      markers.push(marker);
      return marker;
    },
    registerDecoration: decorated,
  };
  return { terminal: terminal as unknown as Terminal, markers, decorated, actions };
}

it("splits a keyword and an address over wrapped xterm cells and releases stale decorations", () => {
  vi.useFakeTimers();
  try {
    const lines = ["猫 ERR", "OR 2001:db8", "::1"];
    const { terminal, markers, decorated, actions } = fakeTerminal(lines, [
      [2, 1, 1, 1, 1],
      Array(11).fill(1),
      [1, 1, 1],
    ]);
    const stop = highlightViewport(terminal, defaults);
    expect(decorated.mock.calls.map(([d]) => [d.marker.line, d.x, d.width])).toEqual([
      [0, 3, 3],
      [1, 0, 2],
      [1, 3, 8],
      [2, 0, 3],
    ]);
    actions.write!();
    vi.advanceTimersByTime(65);
    expect(decorated).toHaveBeenCalledTimes(4);
    lines[1] = "OR hello   ";
    actions.write!();
    vi.advanceTimersByTime(65);
    expect(markers[0]!.dispose).toHaveBeenCalledOnce();
    actions.buffer!();
    stop();
    vi.runAllTimers();
    expect(Object.keys(actions)).toEqual([]);
    markers.forEach((m) => expect(m.dispose).toHaveBeenCalledOnce());
  } finally {
    vi.useRealTimers();
  }
});
