import { useState } from "react";
import { Modal } from "../../project/Modal";
import { sliceNumber, type SliceBlock } from "./blocks";
import { noteName } from "./samplerLayout";

export function ReplaceOne({ choices, preferred, pick, cancel }: {
  choices: SliceBlock[]; preferred: string; pick: (id: string) => void; cancel: () => void;
}) {
  const [id, select] = useState(preferred);
  return <Modal title="Which slice should One play?" onDismiss={cancel}>
    <p className="modal-message">The slice that One plays goes away. Choose another one.</p>
    <select aria-label="Replacement slice" className="btn" value={id} onChange={e => select(e.target.value)}>
      {choices.map(s => <option value={s.id} key={s.id}>Slice {sliceNumber(s)} · {noteName(s.key)}</option>)}
    </select>
    <div className="modal-actions">
      <button type="button" className="btn" onClick={cancel}>Cancel</button>
      <button type="button" className="btn primary" onClick={() => pick(id)}>Use slice</button>
    </div>
  </Modal>;
}
