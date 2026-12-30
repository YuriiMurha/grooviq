import type { Folder } from "./browser";

// Personal grants start at one. Zero exists only when a validated pack is installed.
export const starterRoot = 0;

export const missingFolder = "Grooviq can’t find this folder. Reconnect the drive or put the folder back, then refresh it.";

export function limitDescription(limit: string) {
  switch (limit) {
    case "visits": return "too many items to look through";
    case "sounds": return "too many sounds";
    case "depth": return "folders nested too deep";
    case "name": return "a name is too long";
    case "path": return "a path is too long";
    case "memory": return "too much text to keep in memory";
    default: return "scan limit reached";
  }
}

export function folderAction(folder: Folder) {
  if (folder.id === starterRoot) return;
  switch (folder.status) {
    case "missing": case "unreadable": return "refresh";
    case "stalled": return "cancel";
    case "ready": return folder.limits?.length ? "choose" : undefined;
  }
}

export function problem(folder: Folder) {
  switch (folder.status) {
    case "missing": return missingFolder;
    case "unreadable": return "Grooviq can’t read this folder. Check that you can open it on this computer, then refresh it.";
    case "failed": return "Scan failed. Try refreshing this folder.";
    case "cancelled": return "Scan cancelled. Refresh to try again.";
    case "stalled": return "The drive isn’t responding. Check its connection or cancel the scan.";
    case "queued": return "Waiting to scan…";
    case "scanning": return "Scanning · " + (folder.scanned ?? 0).toLocaleString("en-US") + " sounds";
    default: return folder.warning;
  }
}
