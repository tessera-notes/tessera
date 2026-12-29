// What Android's back button closes: the most recently opened drawer, sheet,
// prompt or switcher first. Each open thing registers a closer while open.

export class BackStack {
  private closers: (() => void)[] = [];

  /** Register a closer; returns a function that unregisters it. */
  push(close: () => void): () => void {
    this.closers.push(close);
    return () => {
      const i = this.closers.lastIndexOf(close);
      if (i >= 0) this.closers.splice(i, 1);
    };
  }

  /** Close the latest open thing. False when nothing is open. */
  handle(): boolean {
    const close = this.closers.pop();
    if (!close) return false;
    close();
    return true;
  }
}
