import { Menu, type MenuEntry } from "../kit/Menu";
import { shortcutLabel, type MenuAction } from "./shortcuts";

const ITEMS: MenuEntry<MenuAction>[] = [
  { action: "new", icon: "file-plus", label: "New", hint: "Starts an empty project. It asks first if this one has unsaved changes." },
  { action: "open", icon: "folder-open", label: "Open…", hint: "Opens a project file. It asks first if this one has unsaved changes." },
  { action: "save", icon: "save", label: "Save", hint: "Saves the project to its file. A new project asks where." },
  { action: "saveAs", icon: "save-all", label: "Save as…", hint: "Saves the project to a new file." },
  { action: "export", icon: "upload", label: "Export WAV…", hint: "Writes the current pattern or whole song to a WAV file." },
];

interface Props {
  name: string;
  platform: string;
  onAction: (action: MenuAction) => void;
  onError: (message: string) => void;
}

/** The project name as a menu button: New, Open, Save, Save as and Export, with their shortcuts. */
export function ProjectMenu({ name, platform, onAction, onError }: Props) {
  return (
    <div className="project-anchor">
      <Menu label="Project" triggerClass="project-name" title={name}
        hint="The project menu: new, open, save and export."
        items={ITEMS.map((item) => ({ ...item, shortcut: shortcutLabel(item.action, platform) }))}
        onAction={onAction} onError={onError}>
        <span className="project-name-text">{name}</span>
      </Menu>
    </div>
  );
}
