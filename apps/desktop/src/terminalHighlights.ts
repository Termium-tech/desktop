import type { Terminal, IBufferLine, IMarker } from "@xterm/xterm";
import type { Settings } from "./model";
import { makeMatcher, type Span } from "./terminalMatcher";

// xterm positions columns in cells. A single cell can contain several UTF-16
// units and a wide glyph occupies two columns including a placeholder.
function cellBounds(line: IBufferLine, text: string) {
  const starts: number[] = [],
    ends: number[] = [];
  for (let col = 0; col < line.length && starts.length < text.length;) {
    const cell = line.getCell(col);
    if (!cell) break;
    const width = cell.getWidth() || 1;
    const length = cell.getChars().length || 1;
    for (let i = 0; i < length; i++) {
      starts.push(col);
      ends.push(col + width);
    }
    col += width;
  }
  return { starts, ends };
}

type Style = Pick<Settings, "highlightRules" | "palette" | "customPalettes" | "highlight">;
type Row = { marker?: IMarker; key: string; offset: number; length: number };
type Part = { y: number; line: IBufferLine; offset: number; text: string };

export function highlightViewport(terminal: Terminal, settings: Style) {
  const match = makeMatcher(settings);
  const rows = new Map<number, Row>();
  let timer: number | undefined;
  const clear = () => {
    rows.forEach((r) => r.marker?.dispose());
    rows.clear();
  };
  function decorate(part: Part, spans: Span[], key: string) {
    const { y, offset, line, text } = part;
    rows.get(y)?.marker?.dispose();
    const row: Row = { key, offset, length: text.length };
    rows.set(y, row);
    let bounds: ReturnType<typeof cellBounds> | undefined;
    const buffer = terminal.buffer.active;
    for (const span of spans) {
      if (span.start >= offset + text.length) break;
      if (span.end <= offset || !text) continue;
      bounds ??= cellBounds(line, text);
      const x = bounds.starts[Math.max(span.start - offset, 0)];
      const end = bounds.ends[Math.min(span.end - offset, text.length) - 1];
      if (x === undefined || end === undefined || end <= x) continue;
      row.marker ??= terminal.registerMarker(y - buffer.baseY - buffer.cursorY);
      if (!row.marker) break;
      terminal.registerDecoration({
        marker: row.marker,
        x,
        width: end - x,
        foregroundColor: span.color,
      });
    }
  }

  function refresh() {
    timer = undefined;
    const buffer = terminal.buffer.active;
    const top = buffer.viewportY,
      bottom = top + terminal.rows;
    for (const [y, row] of rows) {
      if (y < top || y >= bottom || !buffer.getLine(y)) {
        row.marker?.dispose();
        rows.delete(y);
      }
    }
    // Include a few off-screen continuations, without ever walking scrollback
    // unboundedly for a long stream without newlines.
    let y = top;
    while (y > 0 && top - y < 4 && buffer.getLine(y)?.isWrapped) y--;
    while (y < bottom) {
      const parts: Part[] = [];
      let key = "";
      do {
        const line = buffer.getLine(y);
        if (!line) {
          y++;
          break;
        }
        const continued = buffer.getLine(y + 1)?.isWrapped;
        const text = line.translateToString(!continued);
        if (y >= top && y < bottom) parts.push({ y, line, text, offset: key.length });
        key += text;
        y++;
        if (!continued) break;
      } while (y < bottom + 4 && key.length < 8192);
      let spans: Span[] | undefined;
      for (const part of parts) {
        const prev = rows.get(part.y);
        if (
          prev?.key === key &&
          prev.offset === part.offset &&
          prev.length === part.text.length &&
          (!prev.marker || (!prev.marker.isDisposed && prev.marker.line === part.y))
        )
          continue;
        spans ??= match(key);
        decorate(part, spans, key);
      }
    }
  }
  const schedule = () => {
    timer ??= window.setTimeout(refresh, 45);
  };
  const invalidate = () => {
    clear();
    schedule();
  };
  const events = [
    terminal.onWriteParsed(schedule),
    terminal.onScroll(schedule),
    terminal.onResize(invalidate),
    terminal.buffer.onBufferChange(invalidate),
  ];
  refresh();
  return () => {
    window.clearTimeout(timer);
    events.forEach((event) => event.dispose());
    clear();
  };
}
