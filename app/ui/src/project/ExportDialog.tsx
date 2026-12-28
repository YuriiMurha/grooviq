import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useEffect, useRef, useState } from "react";
import {
  errorText,
  onExportProgress,
  projectExport,
  projectExportCancel,
  type ExportFormat,
} from "../api/project";
import { useProject } from "./context";
import { exportLoops, readExportTarget, sameTarget, type ExportTarget } from "./exportTarget";
import { exportMessage, formatDuration } from "./exportText";
import { isProjectReplacing, projectGeneration } from "./replacement";
import { Modal } from "./Modal";

const RATES = [44100, 48000, 96000] as const;
/** The project default (spec 5.7). */
const DEFAULT_RATE = 48000;
const LOOPS_MAX = 16;

interface Props {
  /** The project's name, for the suggested file name. */
  name: string;
  onClose: () => void;
}

type Phase =
  | { kind: "options"; error: string | null }
  | { kind: "running"; progress: number }
  | { kind: "done"; text: string; warn: boolean };

/** Confirm the pattern or whole song, choose WAV settings, then pick the file and follow progress. */
export function ExportDialog({ name, onClose }: Props) {
  const { view } = useProject();
  const [target, setTarget] = useState<ExportTarget | null>(null);
  const [retry, setRetry] = useState(0);
  const last = useRef<ExportTarget | undefined>(undefined);
  const backgroundRead = useRef(0);
  const [format, setFormat] = useState<ExportFormat>("pcm24");
  const [rate, setRate] = useState<number>(DEFAULT_RATE);
  const [loops, setLoops] = useState("1");
  const [phase, setPhase] = useState<Phase>({ kind: "options", error: null });
  const cancelled = useRef(false);
  const alive = useRef(false);
  const prompting = useRef(false);
  const running = phase.kind === "running";

  useEffect(() => {
    alive.current = true;
    const unlisten = onExportProgress((fraction) =>
      setPhase((p) => (p.kind === "running" ? { kind: "running", progress: fraction } : p)),
    );
    return () => {
      alive.current = false;
      unlisten.then((stop) => stop());
    };
  }, []);

  const options = phase.kind === "options";
  const emptySong = target?.mode === "song" && target.extent.ticks === 0;
  const updateTarget = (next: ExportTarget) => {
    const changed = last.current && !sameTarget(last.current, next);
    last.current = next;
    setTarget(next);
    if (changed) setPhase({ kind: "options", error: "The export target changed. Check the selection and export again." });
    return !changed;
  };
  const failedRead = (error: unknown) => {
    const message = errorText(error).trim();
    setTarget(null);
    setPhase({ kind: "options", error: /[.!?…]$/u.test(message) ? message : `${message}.` });
  };

  useEffect(() => {
    if (!options || !view || prompting.current) return;
    const id = ++backgroundRead.current;
    let active = true;
    const current = () => active && backgroundRead.current === id && !isProjectReplacing();
    void readExportTarget(current, last.current).then((next) => {
      if (current()) updateTarget(next);
    }, (error) => { if (current()) failedRead(error); });
    return () => { active = false; };
  }, [options, view, retry]);

  const start = async () => {
    if (!target || emptySong || prompting.current || isProjectReplacing()) return;
    // Supersede an in-flight refresh. Recorded notes can refresh the view during the
    // file prompt, but only this operation may recheck the target until it finishes.
    prompting.current = true;
    ++backgroundRead.current;
    const generation = projectGeneration();
    const current = () => alive.current && generation === projectGeneration() && !isProjectReplacing();
    let path: string | null;
    try {
      // The file picker can outlive a change of playback mode. Never write a different
      // target on the strength of the earlier confirmation.
      const before = await readExportTarget(current, target);
      if (!current() || !updateTarget(before)) return;
      try {
        path = await saveDialog({
          title: "Export WAV",
          defaultPath: `${name}.wav`,
          filters: [{ name: "WAV audio", extensions: ["wav"] }],
        });
      } catch (error) {
        if (current()) setPhase({ kind: "options", error: errorText(error) });
        return;
      }
      if (!current()) return;
      const after = await readExportTarget(current, before);
      if (!current() || !updateTarget(after)) return;
      if (!path) {
        setPhase({ kind: "options", error: null });
        return;
      }
    } catch (error) {
      if (current()) failedRead(error);
      return;
    } finally {
      prompting.current = false;
    }
    const count = exportLoops(target, loops);
    cancelled.current = false;
    setPhase({ kind: "running", progress: 0 });
    try {
      const result = await projectExport(path, { sampleRate: rate, format, loops: count });
      if (current()) setPhase({ kind: "done", ...exportMessage(result) });
    } catch (e) {
      // Cancelling is the person's own doing: no error, back to the options.
      if (current()) setPhase({ kind: "options", error: cancelled.current ? null : errorText(e) });
    }
  };

  const cancel = () => {
    cancelled.current = true;
    projectExportCancel().catch(() => {});
  };

  return (
    <Modal title="Export WAV" onDismiss={running ? undefined : onClose}>
      {phase.kind === "running" ? (
        <>
          <div
            className="progress"
            role="progressbar"
            aria-label="Export progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(phase.progress * 100)}
          >
            <div className="progress-fill" style={{ transform: `scaleX(${phase.progress})` }} />
          </div>
          <p className="modal-message">Exporting… {Math.round(phase.progress * 100)}%</p>
          <div className="modal-actions">
            <button type="button" className="btn" data-autofocus data-hint="Stops the export and throws the file away." onClick={cancel}>
              Cancel export
            </button>
          </div>
        </>
      ) : phase.kind === "done" ? (
        <>
          <p
            className={phase.warn ? "modal-message warn" : "modal-message"}
            role={phase.warn ? "alert" : "status"}
          >
            {phase.text}
          </p>
          <div className="modal-actions">
            <button type="button" className="btn primary" data-autofocus data-hint="Closes this window." onClick={onClose}>
              Done
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="modal-message export-target" aria-live="polite">
            {target?.mode === "pattern" ? <>Pattern · <strong>{target.name}</strong></>
              : emptySong ? "The song is empty. Put a pattern into the Playlist first."
              : target?.mode === "song" ? <>
                <strong>Whole song</strong> · {target.extent.bars} {target.extent.bars === 1 ? "bar" : "bars"}
                {" · about "}{formatDuration(target.extent.seconds)}
              </> : phase.error ? "Export target unavailable" : "Checking playback mode…"}
          </p>
          <fieldset className="field">
            <legend>Format</legend>
            <label data-hint="Whole-number samples, 24 bits each: what most programs and mastering chains expect.">
              <input type="radio" name="format" checked={format === "pcm24"} onChange={() => setFormat("pcm24")} />
              24-bit
            </label>
            <label data-hint="Floating-point samples: no rounding, and it keeps levels above full scale.">
              <input type="radio" name="format" checked={format === "float32"} onChange={() => setFormat("float32")} />
              32-bit float
            </label>
          </fieldset>
          <fieldset className="field">
            <legend>Sample rate</legend>
            {RATES.map((r) => (
              <label key={r} data-hint={`Writes the file at ${r / 1000} kHz.`}>
                <input type="radio" name="rate" checked={rate === r} onChange={() => setRate(r)} />
                {`${r / 1000} kHz`}
              </label>
            ))}
          </fieldset>
          {target?.mode === "pattern" && <label className="field row" data-hint="How many times the pattern plays in the file, from 1 to 16.">
            <span>Loops</span>
            <input
              type="number"
              min={1}
              max={LOOPS_MAX}
              step={1}
              value={loops}
              onChange={(e) => setLoops(e.target.value)}
              aria-label="Loops"
            />
          </label>}
          {phase.error && (
            <p className="modal-message warn" role="alert">
              {phase.error}
            </p>
          )}
          <div className="modal-actions">
            {!target && phase.error ? (
              <button type="button" className="btn primary" data-autofocus onClick={() => {
                setPhase({ kind: "options", error: null });
                setRetry((value) => value + 1);
              }}>Try again</button>
            ) : (
              <button type="button" className="btn primary" data-autofocus aria-disabled={!target || emptySong}
                data-hint={emptySong ? "Put a pattern into the Playlist first." : "Asks where to save the file, then exports."} onClick={start}>
                Export…
              </button>
            )}
            <button type="button" className="btn" data-hint="Closes this window without exporting." onClick={onClose}>
              Close
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
