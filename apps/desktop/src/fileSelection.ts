import { countFiles } from "./i18n";
import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import type { Entry } from "./model";
import { pathParts } from "./FolderAddress";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type Side = "primary" | "other";
export type Selection = { side: Side; entries: Entry[]; anchor: string };
export type Drag = {
  side: Side;
  count: number;
  over: boolean;
  folder?: string;
  move?: boolean;
  directory?: boolean;
  external?: boolean;
};
export function fileCount(count: number) {
  return countFiles(count);
}

export function targetPath(path: string, local: boolean, folder?: string) {
  if (!folder) return path;
  const { items, sep } = pathParts(path, local);
  if (folder === "..") return items.at(-2)?.path ?? path;
  return path + (path.endsWith(sep) ? "" : sep) + folder;
}

export function chooseFiles(
  side: Side,
  visible: Entry[],
  current: Selection | null,
  entry: Entry,
  keys: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean },
): Selection | null {
  const add = keys.ctrlKey || keys.metaKey;
  const names = new Set(add ? current?.entries.map((e) => e.name) : []);
  let anchor = entry.name;
  const from = current && keys.shiftKey ? visible.findIndex((e) => e.name === current.anchor) : -1;
  if (from >= 0) {
    const to = visible.indexOf(entry);
    anchor = current!.anchor;
    for (const e of visible.slice(Math.min(from, to), Math.max(from, to) + 1)) names.add(e.name);
  } else if (names.has(entry.name)) names.delete(entry.name);
  else names.add(entry.name);
  if (!names.size) return null;
  return { side, anchor, entries: visible.filter((e) => names.has(e.name)) };
}

function dropTarget(root: HTMLDivElement | null, x: number, y: number) {
  const node = document.elementFromPoint(x, y);
  const pane = node?.closest<HTMLElement>("[data-file-side]");
  const side = pane?.dataset.fileSide;
  if (
    !pane ||
    !root?.contains(pane) ||
    pane.dataset.available === "false" ||
    (side !== "primary" && side !== "other")
  )
    return;
  const folder = node?.closest<HTMLElement>("[data-drop-folder]")?.dataset.dropFolder;
  return { side: side as Side, folder };
}

type NativeDrop = {
  kind: "enter" | "over" | "drop" | "leave";
  count: number;
  ticket: string | null;
  position: { x: number; y: number } | null;
};

// Listen only in the active SFTP tab. Native coordinates are physical
// pixels, while elementFromPoint expects CSS pixels at the current zoom.
export function useExternalDrop(
  root: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  receive: (side: Side, ticket: string, folder?: string) => void,
) {
  const [over, setOver] = useState<Drag | null>(null);
  const receiveRef = useRef(receive);
  receiveRef.current = receive;
  useEffect(() => {
    setOver(null);
    if (!enabled || !isTauri()) return;
    let active = true,
      count = 0;
    const subscription = listen<NativeDrop>("file-drop", ({ payload }) => {
      if (!active) return;
      const { kind, position, ticket } = payload;
      if (!position || kind === "leave" || document.querySelector("dialog[open]")) {
        setOver(null);
        count = 0;
        return;
      }
      if (payload.count) count = payload.count;
      const scale = window.devicePixelRatio || 1;
      const target = dropTarget(root.current, position.x / scale, position.y / scale);
      if (kind === "drop") {
        setOver(null);
        count = 0;
        if (target && ticket) receiveRef.current(target.side, ticket, target.folder);
      } else if (target) {
        setOver((before) =>
          before?.side === target.side && before.folder === target.folder && before.count === count
            ? before
            : { ...target, count, over: true, external: true },
        );
      } else setOver(null);
    }).catch(() => undefined);
    return () => {
      active = false;
      void subscription.then((unlisten) => unlisten?.()).catch(() => {});
    };
  }, [enabled, root]);
  return over;
}

// Keep in-window drags in pointer capture. Hand off to Windows OLE only
// when the pointer leaves the webview with the primary button held.
export function useFileDrag(
  root: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  select: (selection: Selection) => void,
  transfer: (selection: Selection, folder?: string) => void,
  moveWithin: (selection: Selection, folder: string) => void,
  outside: (selection: Selection) => void,
) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const cleanup = useRef<(() => void) | null>(null);
  const skipClick = useRef(false);
  useEffect(() => {
    if (!enabled) cleanup.current?.();
    return () => cleanup.current?.();
  }, [enabled]);

  function begin(e: ReactPointerEvent<HTMLButtonElement>, selection: Selection) {
    if (!enabled || e.button !== 0 || e.isPrimary === false || e.shiftKey || e.ctrlKey || e.metaKey)
      return;
    cleanup.current?.();
    skipClick.current = false;
    const source = e.currentTarget;
    const { pointerId, clientX, clientY } = e;
    let dragging = false;
    const directory = selection.entries.some((item) => item.directory);
    let position: Drag | null = null;
    const hit = (event: PointerEvent): Drag => {
      const target = dropTarget(root.current, event.clientX, event.clientY);
      const folder = target?.folder;
      const same = target?.side === selection.side;
      const over =
        !!target &&
        (same ? !!folder && !selection.entries.some((item) => item.name === folder) : !directory);
      return {
        over,
        folder,
        count: selection.entries.length,
        side: target?.side ?? selection.side,
        move: same,
        directory,
      };
    };
    function move(event: PointerEvent) {
      if (event.pointerId !== pointerId) return;
      if (!dragging) {
        if (Math.hypot(event.clientX - clientX, event.clientY - clientY) < 6) return;
        dragging = true;
        skipClick.current = true;
        select(selection);
        // A webview can lose the pointer between the press and the first
        // movement. Window listeners still handle an in-window drop.
        try {
          source.setPointerCapture?.(pointerId);
        } catch (error) {
          if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
        }
      }
      event.preventDefault();
      if (
        !directory &&
        event.buttons & 1 &&
        navigator.userAgent.includes("Windows NT") &&
        (event.clientX < 0 ||
          event.clientY < 0 ||
          event.clientX >= window.innerWidth ||
          event.clientY >= window.innerHeight)
      ) {
        reset();
        outside(selection);
        return;
      }
      const next = hit(event);
      if (
        next.over !== position?.over ||
        next.folder !== position?.folder ||
        next.side !== position?.side
      ) {
        position = next;
        setDrag(next);
      }
    }
    function finish(event: PointerEvent) {
      if (event.pointerId !== pointerId) return;
      const dest = dragging && hit(event);
      reset();
      if (dest && dest.over) {
        if (dest.move && dest.folder) moveWithin(selection, dest.folder);
        else transfer(selection, dest.folder);
      }
    }
    function cancel(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        reset();
      }
    }
    function reset() {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", reset);
      window.removeEventListener("blur", reset);
      window.removeEventListener("keydown", cancel, true);
      source.removeEventListener("lostpointercapture", reset);
      if (source.hasPointerCapture?.(pointerId)) source.releasePointerCapture(pointerId);
      if (dragging) setDrag(null);
      cleanup.current = null;
    }
    cleanup.current = reset;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", reset);
    window.addEventListener("blur", reset);
    window.addEventListener("keydown", cancel, true);
    source.addEventListener("lostpointercapture", reset);
  }
  return { drag, begin, skipClick };
}
