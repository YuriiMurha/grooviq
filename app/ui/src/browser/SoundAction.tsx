import { ErrorArea } from "../kit/ErrorArea";
import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import type { UndoProps } from "../hint/UndoButton";
import { ConfirmDialog } from "../project/ConfirmDialog";
import { HintBar } from "../hint/HintBar";
import { isProjectReplacing } from "../project/replacement";
import { modalIsOpen } from "../project/shortcuts";
import { soundForUndo } from "./placementUndo";
import { noticeLifetime } from "./notices";
import type { SoundPlacement } from "./useSoundPlacement";

type Props = Pick<SoundPlacement, "notices" | "preview" | "model"> & {
  history: UndoProps;
};

export function SoundAction({ model, notices, preview: drag, history }: Props) {
  const preview = useSyncExternalStore(drag.subscribe, drag.snapshot)?.text;
  const notice = useSyncExternalStore(notices.subscribe, notices.snapshot);
  const line = useRef<HTMLSpanElement>(null);
  const pending = useSyncExternalStore(model.pendingUndo.subscribe, model.pendingUndo.snapshot);
  const native = useSyncExternalStore(history.line.subscribe, history.line.snapshot);
  const pendingSound = soundForUndo(pending, native);
  const visible = useEffectEvent(() => !preview && document.hasFocus() && !document.hidden &&
    !modalIsOpen() && !isProjectReplacing() && !!line.current?.getClientRects().length &&
    !line.current.matches(":hover, :focus-within"));
  useEffect(() => {
    if (!notice || notice.kind === "hint") return;
    return noticeLifetime(() => visible(), () => notices.hide(notice));
  }, [notice, notices]);
  const message = preview ?? notice?.text;
  return <div className={message ? "hintbar sound-action" : "sound-idle"} data-kind={notice?.kind}>
    <span role="status" aria-atomic="true" className="visually-hidden">{notice?.text}</span>
    {message && <span ref={line} className="sound-message">{message}</span>}
    <HintBar history={{ ...history, pendingSound }} />
  </div>;
}

export function SoundQuestion({ question }: Pick<SoundPlacement, "question">) {
  const swap = useSyncExternalStore(question.subscribe, question.snapshot);
  return <ErrorArea name="The sound question" resetKey={swap ? 1 : undefined} onFailure={() => swap?.answer(false)}>
    {swap && <ConfirmDialog title={"Swap the sound of " + swap.name + "?"}
      message={swap.notes === 1
        ? "One note uses slices of this sound. After the swap, it plays the whole new sound."
        : swap.notes + " notes use slices of this sound. After the swap, each plays the whole new sound."}
      onDismiss={() => swap.answer(false)}
      actions={[
        { label: "Cancel", primary: true, hint: "Keep the current sound and its slices.", onSelect: () => swap.answer(false) },
        { label: "Swap sound", hint: "Keep the notes and replace the sound.", onSelect: () => swap.answer(true) },
      ]} />}
  </ErrorArea>;
}
