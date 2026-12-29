import { isProjectReplacing, projectGeneration } from "../project/replacement";
import { modalIsOpen } from "../project/shortcuts";

export type ToastAction = {
  label: string;
  command: "settings" | "saveAs";
  current?: () => boolean;
};
export type Notify = (message: string, warn: boolean, action?: ToastAction, detail?: string) => void;

export function bindAction({ label, command, current }: ToastAction) {
  const project = projectGeneration();
  const valid = () => project === projectGeneration() && (current?.() ?? true);
  return {
    label, command, valid,
    run(execute: (command: ToastAction["command"]) => void) {
      if (!valid() || isProjectReplacing() || modalIsOpen()) return false;
      execute(command);
      return true;
    },
  };
}
