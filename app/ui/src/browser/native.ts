import type { Notify } from "../toast/action";
import { noOutput, previewUnavailable } from "../toast/output";
import { folderNotice, removedNotice, unreadableNotice, workerNotice } from "./placementFlow";
import { missingFolder } from "./folderHelp";
import { invokeCommand } from "../api/ipc";
import type { LibraryError, LibraryFolder, LibrarySnapshot } from "../api/generated/contract";

type Folder = Pick<LibraryFolder, "id" | "name" | "sounds"> & {
  revision: number;
  status: Exclude<LibraryFolder["status"], "saveFailed" | "notAnswering" | "workerFailed"> | "stalled" | "failed";
  scanned?: number;
  warning?: string;
  limits?: readonly string[];
};
type Ref = { root: number; revision: number; id: string };
type Query = Omit<Ref, "id"> & { text: string; category: string; start: number };
type Update = (folders: readonly Folder[], notice?: string, help?: "choose" | Ref) => void;

const notices: Record<LibraryError, string> = {
  storage: "Can’t save sound folders. Check the app’s storage.",
  damagedSettings: "The saved folder list is damaged. Choose folders again.",
  otherInstance: "Change sound folders in the other Grooviq window or restart this one.",
  cacheCleanup: "Some old sound lists couldn’t be cleared.",
  unknownFolder: removedNotice,
  invalidFolder: "Grooviq couldn’t open that folder. Choose a folder you can open on this computer.",
  tooManyFolders: "Remove a folder before adding more.",
  invalidQuery: "Shorten the search and try again.",
  invalidId: "Choose the sound again.",
  stale: "The folder changed. Try again.",
  missing: missingFolder,
  gone: "That sound is no longer there.",
  online: "Only in the cloud. Download it first.",
  unreadable: unreadableNotice,
  busy: "Preview is busy. Try again.",
  memoryFull: "Not enough memory. Let exports finish or remove unused sounds, then try again.",
  timeout: "That took too long. Try again.",
  noDevice: noOutput,
  superseded: "",
  workerFailed: workerNotice,
};

function folderView(folder: LibraryFolder, revision: number): Folder {
  const { id, name, sounds, status, scanned, limits, unreadable } = folder;
  const warning = [
    status === "saveFailed" && "Sounds are ready, but the list couldn’t be saved.",
    unreadable > 0 && "Some items couldn’t be read.",
    limits.length > 0 && "Some sounds may be missing from the list. Try adding a smaller folder that contains the sounds you want.",
  ].filter(Boolean).join(" ");
  return {
    id, name, sounds, revision, limits, scanned: scanned ?? undefined, warning: warning || undefined,
    status: status === "notAnswering" ? "stalled" : status === "workerFailed" ? "failed" : status === "saveFailed" ? "ready" : status,
  };
}

// The shell owns visibility. Closing the overlay suspends polling without
// destroying the waiting selection. No polling is needed for an idle list.
export function nativeLibrary(invoke = invokeCommand, toast?: Notify) {
  let open = true;
  let update: Update | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let serial = 0;
  let revision = 0;
  let versions = new Map<number, { native: string; local: number }>();
  let snapshot: Folder[] | undefined;
  let listNotice: string | undefined;
  let actionNotice: string | undefined;
  let help: "choose" | Ref | undefined;
  let actionId = 0;
  let failures = 0;
  let first = true;
  let nextTicket = 0n;
  let playing: { local: number; native: string } | undefined;

  function publish() {
    if (snapshot) update?.(snapshot, actionNotice ?? listNotice, help);
  }

  function beginAction() {
    const id = ++actionId;
    if (actionNotice) {
      actionNotice = undefined;
      help = undefined;
      publish();
    }
    return id;
  }

  function report(id: number, error: LibraryError, message = notices[error], sound?: Ref) {
    if (id !== actionId || !update || !open) return;
    if (error === "noDevice" && toast) return previewUnavailable(toast);
    actionNotice = message;
    help = error === "invalidFolder" ? "choose" : error === "missing" ? sound : undefined;
    publish();
  }

  function observeTicket(result: LibrarySnapshot) {
    const floor = BigInt(result.ticket);
    if (floor > nextTicket) nextTicket = floor;
    // A reloaded webview has no local ticket for the previous page's voice.
    if (first) {
      first = false;
      if (floor > 0n) void stopNative(result.ticket);
    }
  }

  function accept(result: LibrarySnapshot) {
    const next = new Map<number, { native: string; local: number }>();
    const folders = result.folders.map(folder => {
      const old = versions.get(folder.id);
      const entry = old?.native === folder.revision ? old : { native: folder.revision, local: ++revision };
      next.set(folder.id, entry);
      return folderView(folder, entry.local);
    });
    if (!result.restoring || folders.length) {
      versions = next;
      snapshot = folders;
      listNotice = result.notice ? notices[result.notice] : undefined;
      publish();
    }
    return result.restoring || folders.some(f => f.status === "queued" || f.status === "scanning" || f.status === "stalled");
  }

  async function sync(initial = false) {
    clearTimeout(timer);
    const request = ++serial;
    if (!update || (!open && !initial)) return;
    try {
      const result = await invoke("library_folders");
      observeTicket(result);
      if (request !== serial || !open) return;
      failures = 0;
      const active = accept(result);
      if (active && request === serial) timer = setTimeout(sync, 250);
    } catch {
      if (request !== serial || !open) return;
      const delay = [500, 1000, 2000][failures++] ?? 5000;
      snapshot ??= [];
      listNotice = folderNotice;
      publish();
      if (request === serial) timer = setTimeout(sync, delay);
    }
  }

  function wire(root: number, local: number) {
    const value = versions.get(root);
    if (!value) throw "unknownFolder";
    if (value.local !== local) throw "stale";
    return value.native;
  }

  function ref(sound: Ref) {
    return { root: sound.root, revision: wire(sound.root, sound.revision), id: sound.id };
  }

  async function checked<T>(call: () => Promise<T>): Promise<T> {
    try { return await call(); }
    catch (error) {
      if (error === "stale" || error === "unknownFolder") await sync();
      throw error;
    }
  }

  async function change(action: () => Promise<unknown>) {
    const id = beginAction();
    try { await action(); }
    catch (error) {
      const reason = typeof error === "string" && Object.hasOwn(notices, error) ? error as LibraryError : "workerFailed";
      if (reason !== "superseded") report(id, reason, reason === "workerFailed" ? folderNotice : notices[reason]);
    }
    await sync();
  }

  async function stopNative(ticket: string) {
    const id = actionId;
    try { await invoke("library_stop", { ticket }); }
    catch { report(id, "workerFailed", "Couldn’t stop the preview."); }
  }

  function stop(ticket: number) {
    if (playing?.local !== ticket) return;
    const active = playing;
    playing = undefined;
    void stopNative(active.native);
  }

  return {
    watch(next: Update) {
      update = next;
      void sync(first);
      return () => {
        if (next !== update) return;
        update = undefined;
        ++serial;
        ++actionId;
        clearTimeout(timer);
        if (playing) stop(playing.local);
      };
    },
    setOpen(value: boolean) {
      if (open === value) return;
      open = value;
      if (!open && playing) stop(playing.local);
      void sync();
    },
    choose: () => change(() => invoke("library_choose")),
    remove: (root: number) => change(() => invoke("library_remove", { root })),
    refresh: (root: number) => change(() => invoke("library_refresh", { root })),
    cancel: (root: number) => change(() => invoke("library_cancel", { root })),
    async search({ root, revision, text, category, start }: Query) {
      const page = await checked(() => invoke("library_search", { root, revision: wire(root, revision), text, category, start }));
      if (wire(root, revision) !== page.revision) throw "stale";
      return { next: page.next, hits: page.hits.map(hit => ({ ...hit, root, revision })) };
    },
    // Resolve the original revision immediately before handing the edit to
    // the project queue. A rejected stale ID refreshes the same panel.
    async submit<T>(sound: Ref, send: (source: ReturnType<typeof ref>) => Promise<T>) {
      beginAction();
      return checked(() => {
        const source = ref(sound);
        if (snapshot?.find(f => f.id === source.root)?.status === "missing") throw "missing";
        return send(source);
      });
    },
    async contains(sound: Ref) {
      return checked(() => invoke("library_contains", ref(sound)));
    },
    async describe(sound: Ref) {
      const detail = await checked(() => invoke("library_describe", ref(sound)));
      return detail.kind === "audio" ? detail : detail.kind;
    },
    async preview(sound: Ref, ticket: number) {
      const id = beginAction();
      const request = { local: ticket, native: String(++nextTicket) };
      playing = request;
      try {
        await checked(() => invoke("library_preview", { ...ref(sound), ticket: request.native }));
      } catch (error) {
        if (playing !== request || error === "superseded") return;
        if (error === "busy" || error === "memoryFull" || error === "timeout" || error === "noDevice" || error === "missing" || error === "stale") {
          report(id, error, notices[error], sound);
          return;
        }
        throw error;
      } finally {
        if (playing === request) playing = undefined;
      }
    },
    stop,
  };
}
