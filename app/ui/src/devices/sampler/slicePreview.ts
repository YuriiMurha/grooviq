import type { SamplerRequest, SamplerReply } from "../../api/sampler";

type Start = Extract<SamplerRequest, { kind: "preview" }>;
type Request = Start | Extract<SamplerRequest, { kind: "stop" | "progress" }>;
type Library = { playing: boolean; stop(): void; subscribe(listener: () => void): () => void };

/** The native sampler has one preview slot. A start can acquire it after
 * its editor has closed. Retire that token before admitting the next start. */
export class SlicePreview {
  private starts = Promise.resolve();
  private reads = Promise.resolve();
  private active?: () => void;
  private library?: Library;
  private readonly send: (request: Request) => Promise<SamplerReply>;
  private readonly errorText: (error: unknown) => string;

  constructor(send: (request: Request) => Promise<SamplerReply>, errorText: (error: unknown) => string) {
    this.send = send;
    this.errorText = errorText;
  }

  connect(library: Library) {
    this.library = library;
    const off = library.subscribe(() => { if (library.playing) this.stop(); });
    return () => { off(); this.library = undefined; this.stop(); };
  }

  stop = () => { this.active?.(); };

  start(request: Start, position: (value: number) => void, end: (reason?: string) => void) {
    this.stop();
    this.library?.stop();
    let token: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = (id: string) => this.send({ kind: "stop", token: id }).catch(() => undefined);
    const finish = (reason?: string) => {
      if (this.active !== stop) return;
      this.active = undefined;
      clearTimeout(timer);
      if (token) void release(token);
      end(reason);
    };
    const stop = () => finish();
    this.active = stop;
    const receive = async (command: Request) => {
      if (this.active !== stop) return;
      try {
        const { result } = await this.send(command);
        if (this.active !== stop) {
          if (command.kind === "preview" && result.kind === "preview") await release(result.token);
          return;
        }
        if (result.kind === "refused") return finish(result.message);
        if (result.kind !== "preview" || (token && token !== result.token)) return finish("Preview is unavailable.");
        if (result.position === null) {
          token = undefined;
          return finish();
        }
        const id = token = result.token;
        position(result.position);
        timer = setTimeout(() => {
          this.reads = this.reads.then(() => receive({ kind: "progress", token: id }));
        }, 33);
      } catch (error) { finish(this.errorText(error)); }
    };
    this.starts = this.starts.then(() => receive(request));
    return stop;
  }
}
