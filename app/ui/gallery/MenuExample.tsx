import { useState } from "react";
import { Menu } from "../src/kit/Menu";
import { IconButton } from "../src/kit/icons";
import { Modal } from "../src/project/Modal";

function Example() {
  const [picked, setPicked] = useState("None");
  return <>
    <Menu title="Gallery project" label="Project actions" triggerClass="project-name"
      items={[
        { action: "New", label: "New", icon: "file-plus", shortcut: "⌘N" },
        { action: "Save", label: "Save", icon: "save", shortcut: "⌘S", disabled: true },
        { action: "Export", label: "Export", icon: "upload", shortcut: "⌘R" },
      ]} onAction={setPicked}>
      Gallery project
    </Menu>
    <div className="gallery-fixture-witness">Last action: <output aria-label="Last action">{picked}</output></div>
  </>;
}

export function MenuExample() {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return <>
    <Example />
    <button className="btn" type="button" onClick={() => setOpen(true)}>Try in dialog</button>
    {open && <Modal title="Menu in a dialog" onDismiss={close}>
      <div className="gallery-strip">
        <Example />
        <IconButton label="Close dialog" icon="x" onClick={close} />
      </div>
    </Modal>}
  </>;
}
