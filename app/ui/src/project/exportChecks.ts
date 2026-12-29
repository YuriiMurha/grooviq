import { readExportTarget, sameTarget, type ExportTarget } from "./exportTarget";

/** One dialog's background refreshes and the checks on either side of the file picker. */
export class ExportChecks {
  private started = 0;
  private shown = 0;
  private last?: ExportTarget;

  constructor(
    private readonly showTarget: (target: ExportTarget) => void,
    private readonly failedRead: (error: unknown) => void,
    private readonly changedTarget: (target: ExportTarget) => void,
  ) {}

  /** A refresh may overtake either check. Keep its failure, or explain why
   * the target on screen can no longer be confirmed against the original click. */
  confirm(expected: ExportTarget, checked: ExportTarget | null): checked is ExportTarget {
    if (!this.last) return false;
    if (checked && sameTarget(checked, this.last) && sameTarget(expected, checked)) return true;
    this.changedTarget(this.last);
    return false;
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
