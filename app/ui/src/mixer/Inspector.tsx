import { useCallback, useRef } from "react";
import { ListPicker } from "../layout/ListPicker";
import { Icon } from "./icons";
import { OutputChoice } from "./OutputChoice";
import { UnsupportedButton } from "./UnsupportedButton";
import { availableDetectorSources, moveTarget, unsupportedReason, type MixerDetector, type MixerError, type MixerInsert, type MixerOption, type MixerProps, type MixerTrack } from "./mixerModel";
import type { StripActions } from "./TrackStrip";
import type { ReactNode } from "react";

interface InspectorProps {
  track: MixerTrack | null;
  master: boolean;
  masterOutput: string;
  removed: boolean;
  effects: readonly MixerOption[];
  error: MixerError | null;
  actions: StripActions;
  nodes: ReadonlyMap<string, MixerTrack>;
  unsupported: MixerProps["unsupported"];
  insertEditor?: ReactNode;
  rememberInsertOpener: (button: HTMLButtonElement) => void;
}

/** Main output and insert slots for the host's selected strip. */
export function Inspector({ track, master, masterOutput, removed, effects, error, actions, nodes, unsupported, insertEditor, rememberInsertOpener }: InspectorProps) {
  const errorTrack = error?.nodeId != null && error.nodeId !== track?.id ? nodes.get(error.nodeId) : undefined;
  return (
    <aside className="mx-inspector" aria-label="Selected mixer track" tabIndex={-1} aria-busy={track?.pending || undefined}>
      {track ? (
        <>
          <header className="mx-ihead">
            <h2>{track.name}</h2>
            <span className="mx-kind">{track.kind}</span>
          </header>
          <div className="mx-rack-fields">
            <div className="mx-field">
              <span>Main output</span>
              {master ? <ListPicker label="Main output" disabled value={null} options={[]} placeholder={masterOutput} onCommit={() => {}} />
                : <OutputChoice track={track} nodes={nodes} command={actions.command} />}
            </div>
            <div className="mx-field">
              <span>Insert chain</span>
              <ListPicker
                label="Insert chain"
                options={effects}
                value={null}
                placeholder={effects.length ? "Add an effect…" : "No effects available"}
                disabled={track.pending || effects.length === 0}
                onCommit={(effectId) => actions.command({ type: "addInsert", nodeId: track.id, effectId })}
              />
            </div>
          </div>
          <div className="mx-rack-slots">
            <h3>Slots</h3>
            {track.inserts.length === 0 ? <p className="mx-mini">No effects</p> : (
              <ol className="mx-inserts">
                {track.inserts.map((slot, i) => (
                  <InsertRow key={slot.id} track={track} slot={slot} index={i} unsupported={unsupported} command={actions.command}
                    rememberInsertOpener={rememberInsertOpener} />
                ))}
              </ol>
            )}
          </div>
          {insertEditor}
        </>
      ) : (
        <p className="mx-empty">{removed ? "The selected track is no longer in the mixer. Select another strip." : "Select a strip to see its insert rack."}</p>
      )}
      <p className="mx-notice" role="status">
        {errorTrack && `${errorTrack.name}: `}{error?.message}
      </p>
    </aside>
  );
}

interface InsertRowProps {
  track: MixerTrack;
  slot: MixerInsert;
  index: number;
  unsupported: MixerProps["unsupported"];
  command: StripActions["command"];
  rememberInsertOpener: InspectorProps["rememberInsertOpener"];
}

function InsertRow({ track, slot, index, unsupported, command, rememberInsertOpener }: InsertRowProps) {
  const { id: nodeId, inserts, pending } = track;
  const { id: slotId, detector } = slot;
  const bypassReason = unsupportedReason(unsupported, "setInsertActive");
  const detectorReason = unsupportedReason(unsupported, "setDetector");
  const move = (dir: -1 | 1) => {
    const to = moveTarget(inserts, slotId, dir);
    if (to) command({ type: "moveInsert", nodeId, slotId, ...to });
  };
  return (
    <li className="mx-insert" aria-label={slot.name}>
      <div className="mx-insert-row">
        <span className="mx-slot-index" aria-hidden="true">{index + 1}</span>
        <button type="button" className="mx-open" title={slot.name} aria-label={`Open ${slot.name}`}
          onClick={(event) => {
            rememberInsertOpener(event.currentTarget);
            command({ type: "openInsert", nodeId, slotId });
          }}>{slot.name}</button>
        <UnsupportedButton type="button" className="mx-tool mx-bypass" role="switch" aria-label="On" aria-checked={slot.active}
          disabled={pending} title={`Enable or bypass ${slot.name}`} reason={bypassReason}
          onClick={() => command({ type: "setInsertActive", nodeId, slotId, active: !slot.active })}>
          {slot.active ? "On" : "Off"}
        </UnsupportedButton>
        <button type="button" className="mx-icon-btn" aria-label={`Move ${slot.name} earlier`} title="Move earlier" disabled={pending || index === 0} onClick={() => move(-1)}>
          <Icon name="up" />
        </button>
        <button type="button" className="mx-icon-btn" aria-label={`Move ${slot.name} later`} title="Move later" disabled={pending || index === inserts.length - 1} onClick={() => move(1)}>
          <Icon name="down" />
        </button>
        <button type="button" className="mx-icon-btn" aria-label={`Remove ${slot.name}`} title="Remove insert" disabled={pending} onClick={() => command({ type: "removeInsert", nodeId, slotId })}>
          <Icon name="remove" />
        </button>
      </div>
      {detector && (
        <DetectorInputs detector={detector} nodeId={nodeId} slotId={slotId} pending={pending} reason={detectorReason} command={command} />
      )}
    </li>
  );
}

function DetectorInputs({ detector, nodeId, slotId, pending, reason, command }: {
  detector: MixerDetector;
  nodeId: string;
  slotId: string;
  pending?: boolean;
  reason?: string;
  command: StripActions["command"];
}) {
  const section = useRef<HTMLDivElement>(null);
  const keepFocus = useCallback((row: HTMLDivElement | null) => {
    if (!row) return;
    // Accepted retargets and removals retire the old key. Keep focus in the picker group.
    return () => {
      if (row.contains(document.activeElement)) {
        section.current?.querySelector<HTMLButtonElement>(":scope > .list-picker")?.focus({ preventScroll: true });
      }
    };
  }, []);
  const preOptions = availableDetectorSources(detector, true);
  const postOptions = availableDetectorSources(detector, false);
  const disabled = pending || reason !== undefined;
  return (
    <div className="mx-field" ref={section}>
      <span>Sidechain input</span>
      <ListPicker
        label="Sidechain input"
        options={postOptions}
        value={null}
        placeholder={postOptions.length ? "Add a source…" : "No sources available"}
        disabled={disabled || postOptions.length === 0}
        reason={reason}
        onCommit={(sourceId) => command({ type: "setDetector", nodeId, slotId, sourceId, previous: null })}
      />
      {reason && <span className="mx-mini">{reason}</span>}
      {detector.feeds.map(({ sourceId, sourceName, pre, muted }) => {
        const tap = pre ? "Pre" : "Post";
        const feedName = `${sourceName} · ${tap}-fader`;
        const options = pre ? preOptions : postOptions;
        const previous = { sourceId, pre };
        return (
          <div key={JSON.stringify([sourceId, pre])} ref={keepFocus} className="mx-detector-feed" role="group" aria-label={feedName}>
            <ListPicker
              label={`Source for ${tap.toLowerCase()}-fader feed`}
              options={options}
              value={null}
              placeholder={sourceName}
              disabled={disabled || options.length === 0}
              reason={reason}
              onCommit={(nextSourceId) => command({ type: "setDetector", nodeId, slotId, sourceId: nextSourceId, previous })}
            />
            <span>{tap}</span>
            <UnsupportedButton type="button" className="mx-tool" aria-label={`Mute ${feedName}`} aria-pressed={muted}
              aria-disabled={pending || undefined} title={`Mute ${feedName}`} reason={reason}
              onClick={pending ? undefined : () => command({ type: "setDetectorMuted", nodeId, slotId, ...previous, muted: !muted })}>
              Mute
            </UnsupportedButton>
            <UnsupportedButton type="button" className="mx-icon-btn" aria-label={`Remove ${feedName}`}
              aria-disabled={pending || undefined} title="Remove sidechain feed" reason={reason}
              onClick={pending ? undefined : () => command({ type: "setDetector", nodeId, slotId, sourceId: null, previous })}>
              <Icon name="remove" />
            </UnsupportedButton>
          </div>
        );
      })}
    </div>
  );
}
