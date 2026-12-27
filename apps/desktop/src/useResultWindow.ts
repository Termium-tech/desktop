import { useLayoutEffect, useRef, useState } from "react";

type Viewport = { top: number; height: number; columns: number; pitch: number; gap: number };
const initial: Viewport = { top: 0, height: 500, columns: 1, pitch: 58, gap: 0 };
const headerHeight = 34;

// Both the home screen and the floating picker have a flexible height. Fit
// complete rows into that space so the footer never cuts through a server
// name when the window opens or the system scale changes.
function fitLauncher(el: HTMLDivElement, headings: number[], total: number) {
  el.style.maxHeight = "";
  const css = getComputedStyle(el);
  const row = parseFloat(css.getPropertyValue("--result-height"));
  if (!row || el.scrollHeight <= el.clientHeight) return;
  const room = el.clientHeight;
  const padding = parseFloat(css.paddingTop) + parseFloat(css.paddingBottom);
  let height = padding;
  for (let i = 0; i < total; i++) {
    const next = height + row + (headings.includes(i) ? headerHeight : 0);
    if (next > room + 1) break;
    height = next;
  }
  if (height > padding) el.style.maxHeight = height + "px";
}

// Keep the scroll bar proportional to the complete result set. A shortcut to
// the last host must not force React to mount every intermediate result.
export function useResultWindow(
  total: number,
  headings: number[],
  pos: number,
  active: string | undefined,
  tiles: boolean,
  resetKey: string,
) {
  const scroll = useRef<HTMLDivElement>(null);
  const current = useRef<HTMLDivElement>(null);
  const [window, setWindow] = useState<Viewport>(initial);
  const virtual = total > 80;
  const { top, height, columns, pitch, gap } = window;
  const rowBefore = (index: number) =>
    Math.floor(index / columns) * pitch + headings.filter((n) => n < index).length * headerHeight;
  const sections = headings.join(",");
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || !headings.length) return;
    const fit = () => fitLauncher(el, headings, total);
    fit();
    globalThis.addEventListener("resize", fit);
    return () => globalThis.removeEventListener("resize", fit);
  }, [total, sections]);

  function measure() {
    const el = scroll.current;
    if (!el || !virtual) return;
    const css = getComputedStyle(el);
    const count = tiles ? Math.max(1, css.gridTemplateColumns.trim().split(/\s+/).length) : 1;
    const spacing = tiles ? parseFloat(css.rowGap) || 0 : 0;
    const pitch = (parseFloat(css.getPropertyValue("--result-height")) || 58) + spacing;
    const next = {
      top: el.scrollTop,
      height: el.clientHeight || 500,
      columns: count,
      pitch,
      gap: spacing,
    };
    setWindow((old) =>
      old.top === next.top &&
      old.height === next.height &&
      old.columns === count &&
      old.pitch === pitch &&
      old.gap === spacing
        ? old
        : next,
    );
  }
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || !virtual) return;
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [virtual, tiles, total, resetKey]);

  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    if (!virtual) {
      current.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      return;
    }
    const start = rowBefore(pos);
    const end = start + pitch + (headings.includes(pos) ? headerHeight : 0);
    const available = el.clientHeight || height;
    if (start < el.scrollTop) el.scrollTop = start;
    else if (end > el.scrollTop + available - 12) el.scrollTop = end - available + 12;
    measure();
  }, [active, pos, virtual, columns, pitch, resetKey, height]);

  const start = virtual
    ? Math.min(
        Math.max(0, Math.floor((top - headings.length * headerHeight) / pitch) - 6) * columns,
        Math.floor(Math.max(0, total - 1) / columns) * columns,
      )
    : 0;
  const end = virtual ? Math.min(total, (Math.ceil((top + height) / pitch) + 6) * columns) : total;
  const before = Math.max(0, rowBefore(start) - gap);
  const after =
    end === total
      ? 0
      : Math.ceil((total - end) / columns) * pitch +
        headings.filter((n) => n >= end).length * headerHeight -
        gap;

  return {
    scroll,
    current,
    start,
    end,
    before,
    after,
    virtual,
    onScroll: virtual ? measure : undefined,
  };
}
