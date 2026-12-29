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
  const line = useRef<HTMLDivElement>(null);
  const pending = useSyncExternalStore(model.pendingUndo.subscribe, model.pendingUndo.snapshot);
  const [checked, setChecked] = useState<{ sound: typeof pending; view: UndoProps["view"] }>();
  const { view } = history;
  useEffect(() => {
    if (!pending) return;
    let live = true;
    void model.pendingIsCurrent(pending).then(current => {
      if (live) setChecked(current ? { sound: pending, view } : undefined);
    });
    return () => { live = false; };
  }, [model, pending, view]);
  const pendingSound = pending && checked?.sound === pending && checked.view === view ? pending : undefined;
  const visible = useEffectEvent(() => !preview && document.hasFocus() && !document.hidden &&
    !modalIsOpen() && !isProjectReplacing() && !line.current?.matches(":hover, :focus-within"));
  useEffect(() => {
    if (!notice || notice.kind === "hint") return;
    return noticeLifetime(() => visible(), () => notices.hide(notice));
  }, [notice, notices]);
  const message = preview ?? notice?.text;
  return <div ref={line} className={message ? "hintbar sound-action" : "sound-idle"}>
    <span role="status" aria-atomic="true" className="visually-hidden">{notice?.text}</span>
    {message && <span className="sound-message">{message}</span>}
    <HintBar history={{ ...history, pendingSound }} />
  </div>;
}
