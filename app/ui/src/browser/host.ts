import type { CommandMap } from "../api/generated/contract";
import type { ProjectStamp } from "../project/context";
import type { BrowserHost, Sound } from "./browser";
import type { RecoveredPlacement } from "./placementFlow";
import { nativeLibrary } from "./native";
import { copyDestination, settledWaiting, validDestination, type Destination } from "./placement";

export interface PlacementPort {
  // Null while a project is being replaced or a modal blocks editing.
  current: () => ProjectStamp | null;
  waiting: (sound: Sound | null) => void;
  report: (message: string) => void;
  progress?: BrowserHost["progress"];
  start?: () => Promise<boolean>;
  active?: BrowserHost["active"];
  cancelPlacement?: BrowserHost["cancelPlacement"];
  // The project queue must recheck the captured stamp when the edit runs.
  submit: (request: {
    project: ProjectStamp;
    sound: CommandMap["library_contains"]["args"];
    destination: Destination;
  }) => Promise<void | RecoveredPlacement>;
}

export function placementHost(port: PlacementPort, library = nativeLibrary()): BrowserHost {
  const waiting = settledWaiting<Sound>(port.waiting);
  return {
    ...library,
    watch(update) {
      void port.start?.();
      return library.watch(update);
    },
    progress: port.progress,
    active: port.active,
    cancelPlacement: port.cancelPlacement,
    waiting: waiting.waiting,
    current: () => port.current(),
    report: message => port.report(message),
    async place(sound, target) {
      const current = port.current();
      const origin = target.project;
      if (!current || current.generation !== origin.generation || current.replacements !== origin.replacements) {
        throw "projectChanged";
      }
      const project = { generation: origin.generation, replacements: origin.replacements };
      const destination = copyDestination(target.destination);
      if (!validDestination(destination, project.generation)) throw "projectChanged";
      return library.submit(sound, source => {
        waiting.flush();
        return port.submit({ project, destination, sound: source });
      });
    },
  };
}
