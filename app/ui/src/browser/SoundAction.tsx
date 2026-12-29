import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import type { UndoProps } from "../hint/UndoButton";
import { HintBar } from "../hint/HintBar";
import { isProjectReplacing } from "../project/replacement";
import { modalIsOpen } from "../project/shortcuts";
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
  const [newer, setNewer] = useState<{ sound: typeof pending; native: typeof native }>();
  useEffect(() => {
    if (!pending || typeof native === "string") return;
    let live = true;
    void pending.head.then(token => {
      if (live) setNewer(token !== undefined && token !== (native?.token ?? null) ? { sound: pending, native } : undefined);
    });
    return () => { live = false; };
  }, [pending, native]);
  const pendingSound = pending && !(newer?.sound === pending && newer.native === native) ? pending : undefined;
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
