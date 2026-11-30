import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { MixerPanelInsertEditor } from "../../mixer/MixerPanel";
import { registerGestureCancellation } from "../../project/pending";
import { isProjectReplacing, onProjectReplacing } from "../../project/replacement";
import { useLatest } from "../controls/gesture";
import { DEAD_GESTURE, type Gesture } from "../paramGestures";

type Draft = { index: number; value: number };

export function useInsertBank(editor: MixerPanelInsertEditor, valid: boolean) {
  const latest = useLatest(editor);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [submitted, setSubmitted] = useState<{ detail: MixerPanelInsertEditor["detail"]; change: Draft } | null>(null);
  const [writing, setWriting] = useState(false);
  const [refused, setRefused] = useState(false);
  const active = useRef<object | null>(null);
  const write = useRef<object | null>(null);
  const locked = writing || editor.pending || !valid;
  // The checked bank takes over on readback. A no-op write may settle without a new detail.
  if (submitted && (submitted.detail !== editor.detail || (!writing && !editor.pending))) {
    setSubmitted(null);
  }
  const blocked = () => write.current !== null || latest.current.pending || !valid || isProjectReplacing();

  const cancel = useCallback(() => {
    if (!active.current) return false;
    active.current = null;
    setDraft(null);
    return true;
  }, []);
  useLayoutEffect(() => {
    // Retire a draft based on a bank the host is revalidating, even if only another insert changed.
    cancel();
  }, [cancel, editor.detail, editor.pending]);

  useLayoutEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !cancel()) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", onKeyDown, true);
    const offTransition = registerGestureCancellation(cancel);
    const offReplacement = onProjectReplacing(cancel);
    return () => {
      active.current = null;
      write.current = null;
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", onKeyDown, true);
      offTransition();
      offReplacement();
    };
  }, [cancel]);

  async function submit(action: (checked: MixerPanelInsertEditor) => Promise<boolean>, change?: Draft) {
    if (blocked()) return;
    cancel();
    const request = {};
    write.current = request;
    const checked = latest.current;
    setSubmitted(change ? { detail: checked.detail, change } : null);
    setWriting(true);
    setRefused(false);
    try {
      const accepted = await action(checked);
      if (!accepted && write.current === request) {
        setSubmitted(null);
        setRefused(true);
      }
    } catch {
      if (write.current === request) {
        setSubmitted(null);
        setRefused(true);
      }
    } finally {
      if (write.current === request) {
        write.current = null;
        setWriting(false);
      }
    }
  }

  function set(index: number, value: number) {
    void submit(({ detail, setParams }) => {
      if (detail.params[index] === value) return Promise.resolve(true);
      const bank = [...detail.params];
      bank[index] = value;
      return setParams(bank);
    }, { index, value });
  }

  function begin(index: number): Gesture {
    if (blocked()) return DEAD_GESTURE;
    cancel();
    const token = {};
    const { detail } = latest.current;
    active.current = token;
    const alive = () => active.current === token && latest.current.detail === detail && !blocked();
    return {
      alive,
      input: (value) => {
        if (!alive()) return false;
        setDraft({ index, value });
        return true;
      },
      commit: (value) => {
        if (alive()) set(index, value);
      },
      cancel: () => {
        if (active.current === token) cancel();
      },
    };
  }

  const shown = draft ?? (submitted?.detail === editor.detail ? submitted.change : null);
  return { shown, writing, locked, refused, begin, set, submit, cancel };
}
