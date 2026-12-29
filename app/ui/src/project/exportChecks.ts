import { readExportTarget, sameTarget, type ExportTarget } from "./exportTarget";

/** One dialog's background refreshes and the checks on either side of the file picker. */
export class ExportChecks {
  private started = 0;
  private shown = 0;
  private last?: ExportTarget;

  constructor(
    private readonly showTarget: (target: ExportTarget) => void,
    private readonly failedRead: (error: unknown) => void,
  ) {}

  /** A newer read may finish between validation and resuming the picker. */
  matches(target: ExportTarget | null): target is ExportTarget {
    return !!target && !!this.last && sameTarget(target, this.last);
  }

  async read(current: () => boolean, previous = this.last) {
    const order = ++this.started;
    let next: ExportTarget;
    try {
      next = await readExportTarget(current, previous);
    } catch (error) {
      if (current() && order > this.shown) {
        this.shown = order;
        this.last = undefined;
        this.failedRead(error);
      }
      return null;
    }
    if (!current()) return null;
    // A check can restore a target lost during the prompt, even on Cancel.
    // A still-pending read has not shown anything yet.
    if (order > this.shown) {
      this.shown = order;
      this.last = next;
      this.showTarget(next);
    }
    return next;
  }
}
