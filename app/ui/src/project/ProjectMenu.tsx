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
  onSettings: () => void;
  onError: (message: string) => void;
}

export function ProjectMenu({ name, platform, onAction, onSettings, onError }: Props) {
  const items: MenuEntry<MenuAction | "settings">[] = [
    ...ITEMS.map(item => ({ ...item, shortcut: shortcutLabel(item.action, platform) })),
    { action: "settings", icon: "settings", label: "Settings", hint: "Choose an output, theme and MIDI devices." },
  ];
  return (
    <div className="project-anchor">
      <Menu label="Project" triggerClass="project-name" title={name}
        hint="Open the project menu to create, open, save, export or change settings." items={items}
        onAction={action => action === "settings" ? onSettings() : onAction(action)} onError={onError}>
        <svg className="project-mark" viewBox="0 0 1024 1024" fill="none" strokeWidth="120" aria-hidden="true">
          <path d="M741.8 319.2A300 300 0 1 0 812 512" stroke="currentColor" />
          <path d="M872 572H532" stroke="var(--accent)" />
        </svg>
        <span className="project-name-text">{name}</span>
      </Menu>
    </div>
  );
}
