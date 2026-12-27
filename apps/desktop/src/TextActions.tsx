import { tr } from "./i18n";
import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ClipboardPaste, Copy, Scissors, TextSelect } from "lucide-react";
import { cmd } from "./Chrome";
import { PickerMenu, type Action } from "./PickerMenu";

type Field = HTMLInputElement | HTMLTextAreaElement;
type Hit = { field: Field; at: { x: number; y: number } };

function replace(field: Field, text: string) {
  if (!field.isConnected || field.disabled || field.readOnly || field.selectionStart == null) return;
  field.focus({ preventScroll: true });
  // Let the webview keep the edit in the field's native undo stack.
  if (document.execCommand?.("insertText", false, text)) return;
  field.setRangeText(text, field.selectionStart, field.selectionEnd ?? field.selectionStart, "end");
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

export function TextActions() {
  const [hit, setHit] = useState<Hit | null>(null);
  const [failed, error] = useState(false);
  useLayoutEffect(() => {
    function context(event: MouseEvent) {
      // Block the browser menu even on blank areas and before React runs.
      // Let our own host, file and terminal handlers receive the event.
      event.preventDefault();
      const field = event.target;
      if (
        !(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) ||
        field.disabled ||
        field.selectionStart === null ||
        field.closest(".term-box")
      ) {
        setHit(null);
        return;
      }
      field.focus({ preventScroll: true });
      const box = field.getBoundingClientRect();
      setHit({
        field,
        at:
          event.clientX || event.clientY
            ? { x: event.clientX, y: event.clientY }
            : { x: box.left + 10, y: box.bottom },
      });
    }
    document.addEventListener("contextmenu", context, true);
    return () => document.removeEventListener("contextmenu", context, true);
  }, []);
  useLayoutEffect(() => {
    if (!failed) return;
    const timer = setTimeout(() => error(false), 2800);
    return () => clearTimeout(timer);
  }, [failed]);
  if (!hit)
    return failed ? (
      <span className="text-copy-error" role="status">
        {tr("Буфер обмена недоступен. Используйте клавиатуру.")}
      </span>
    ) : null;
  const { field, at } = hit;
  const secret = field.type === "password" || field.closest("[data-secret]");
  const disabled = field.selectionStart === field.selectionEnd;
  const copy = async (cut: boolean) => {
    const start = field.selectionStart ?? 0,
      end = field.selectionEnd ?? start;
    const selected = field.value.slice(start, end);
    try {
      await navigator.clipboard.writeText(selected);
      if (
        cut &&
        field.selectionStart === start &&
        field.selectionEnd === end &&
        field.value.slice(start, end) === selected
      )
        replace(field, "");
    } catch {
      error(true);
    }
  };
  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text || !field.isConnected || document.activeElement !== field) return;
      if (typeof DataTransfer !== "undefined" && typeof ClipboardEvent !== "undefined") {
        const data = new DataTransfer();
        data.setData("text/plain", text);
        if (
          !field.dispatchEvent(
            new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
          )
        )
          return;
      }
      replace(field, text);
    } catch {
      error(true);
    }
  };
  const actions: Action[] = [];
  if (!secret) {
    if (!field.readOnly)
      actions.push({
        label: tr("Вырезать"),
        icon: Scissors,
        keys: cmd + "+X",
        disabled,
        run: () => void copy(true),
      });
    actions.push({
      label: tr("Копировать"),
      icon: Copy,
      keys: cmd + "+C",
      disabled,
      run: () => void copy(false),
    });
  }
  if (!field.readOnly)
    actions.push({
      label: tr("Вставить"),
      icon: ClipboardPaste,
      keys: cmd + "+V",
      run: () => void paste(),
    });
  actions.push({
    label: tr("Выделить всё"),
    icon: TextSelect,
    keys: cmd + "+A",
    divider: true,
    disabled: !field.value,
    run: () => field.select(),
  });
  return createPortal(
    <PickerMenu
      at={at}
      keepFocus
      label={tr("Редактирование текста")}
      actions={actions}
      close={() => setHit(null)}
    />,
    field.closest("dialog, .app") ?? document.body,
  );
}
