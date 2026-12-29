import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import type { UndoProps } from "../hint/UndoButton";
import { HintBar } from "../hint/HintBar";
import { isProjectReplacing } from "../project/replacement";
import { modalIsOpen } from "../project/shortcuts";
import { soundIsNext } from "./placementUndo";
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
  // The shared line may be adjusting, reading or unavailable between real heads.
  const [lastHead, setLastHead] = useState<string | null>();
  const head = typeof native === "string" ? lastHead : native?.token ?? null;
  if (head !== lastHead) setLastHead(head);
  const pendingSound = pending && soundIsNext(pending, head) ? pending : undefined;
  const visible = useEffectEvent(() => !preview && document.hasFocus() && !document.hidden &&
    !modalIsOpen() && !isProjectReplacing() && !line.current?.matches(":hover, :focus-within"));
  useEffect(() => {
    if (!notice || notice.kind === "hint") return;
    return noticeLifetime(() => visible(), () => notices.hide(notice));
  }, [notice, notices]);
  const message = preview ?? notice?.text;
  return <div className={message ? "hintbar sound-action" : "sound-idle"}>
    <span role="status" aria-atomic="true" className="visually-hidden">{notice?.text}</span>
    {message && <span ref={line} className="sound-message">{message}</span>}
    <HintBar history={{ ...history, pendingSound }} />
  </div>;
}
