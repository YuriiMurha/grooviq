import { useFindBindings } from "../find/bindings";
import { projectItems } from "../find/commands";
import { Menu, type MenuEntry } from "../kit/Menu";
import { shortcutLabel, type MenuAction } from "./shortcuts";

interface Props {
  name: string;
  platform: string;
  onAction: (action: MenuAction) => void;
  onSettings: () => void;
  onError: (message: string) => void;
}

export function ProjectMenu({ name, platform, onAction, onSettings, onError }: Props) {
  const items: MenuEntry<MenuAction | "settings">[] = projectItems.map(item => ({
    ...item, shortcut: item.action === "settings" ? undefined : shortcutLabel(item.action, platform),
  }));
  const choose = (action: MenuAction | "settings") => action === "settings" ? onSettings() : onAction(action);
  useFindBindings(Object.fromEntries(items.map(({ action }) => [action, {
    run: () => choose(action), anchor: () => document.querySelector<HTMLElement>(".project-name"),
  }])));
  return (
    <div className="project-anchor">
      <Menu label="Project" triggerClass="project-name" title={name}
        hint="Open the project menu to create, open, save, export or change settings." items={items}
        onAction={choose} onError={onError}>
        <svg className="project-mark" viewBox="0 0 1024 1024" fill="none" strokeWidth="120" aria-hidden="true">
          <path d="M741.8 319.2A300 300 0 1 0 812 512" stroke="currentColor" />
          <path d="M872 572H532" stroke="var(--accent)" />
        </svg>
        <span className="project-name-text">{name}</span>
      </Menu>
    </div>
  );
}
