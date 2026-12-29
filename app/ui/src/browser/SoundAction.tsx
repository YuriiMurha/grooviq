import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import type { UndoProps } from "../hint/UndoButton";
import { HintBar } from "../hint/HintBar";
import { isProjectReplacing } from "../project/replacement";
import { modalIsOpen } from "../project/shortcuts";
import { noticeLifetime } from "./notices";
import type { SoundPlacement } from "./useSoundPlacement";

type Props = Pick<SoundPlacement, "notices" | "preview"> & {
  history: UndoProps;
};

export function SoundAction({ notices, preview: drag, history }: Props) {
  const preview = useSyncExternalStore(drag.subscribe, drag.snapshot)?.text;
  const notice = useSyncExternalStore(notices.subscribe, notices.snapshot);
  const line = useRef<HTMLElement>(null);
  const visible = useEffectEvent(() => !preview && document.hasFocus() && !document.hidden &&
    !modalIsOpen() && !isProjectReplacing() && !line.current?.matches(":hover, :focus-within"));
  useEffect(() => {
    if (!notice || notice.kind === "hint") return;
    return noticeLifetime(() => visible(), () => notices.hide(notice));
  }, [notice, notices]);
  return <>
    <span role="status" aria-atomic="true" className="visually-hidden">{notice?.text}</span>
    {preview || notice ? <footer ref={line} className="hintbar sound-action">
      <span>{preview ?? notice?.text}</span>
      {!preview && notice?.token && <button type="button" onClick={() => {
        if (notice.token) history.undo(notice.token);
        notices.hide(notice);
      }}>Undo</button>}
    </footer> : <HintBar history={history} />}
  </>;
}
