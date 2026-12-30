import { isProjectReplacing, projectGeneration } from "../project/replacement";
import { modalIsOpen } from "../project/shortcuts";

export type AppCommand = "settings" | "saveAs";
export type ToastAction = {
  label: string;
  command: AppCommand | (() => void);
  current?: () => boolean;
};
export class ActionError extends Error {
  constructor(message: string, readonly action: ToastAction, readonly detail: string) { super(message); }
}

export type Notify = (message: string, warn: boolean, action?: ToastAction, detail?: string) => void;

export function bindAction({ label, command, current }: ToastAction) {
  const project = projectGeneration();
  const valid = () => project === projectGeneration() && (current?.() ?? true);
  return {
    label, command: typeof command === "function" ? "local" : command, valid,
    run(execute: (command: AppCommand) => void) {
      if (!valid() || isProjectReplacing() || modalIsOpen()) return false;
      if (typeof command === "function") command();
      else execute(command);
      return true;
    },
  };
}
