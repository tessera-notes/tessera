// Minimal event emitter shaped like Obsidian's Events class.

export interface EventRef {
  readonly name: string;
  readonly callback: (...args: never[]) => unknown;
}

export class Events<M extends Record<string, unknown[]>> {
  private handlers = new Map<keyof M, Set<(...args: never[]) => unknown>>();

  on<K extends keyof M & string>(name: K, callback: (...args: M[K]) => unknown): EventRef {
    let set = this.handlers.get(name);
    if (!set) this.handlers.set(name, (set = new Set()));
    set.add(callback as (...args: never[]) => unknown);
    return { name, callback: callback as (...args: never[]) => unknown };
  }

  offref(ref: EventRef): void {
    this.handlers.get(ref.name)?.delete(ref.callback);
  }

  trigger<K extends keyof M & string>(name: K, ...args: M[K]): void {
    for (const cb of [...(this.handlers.get(name) ?? [])]) {
      try {
        (cb as (...a: M[K]) => unknown)(...args);
      } catch (err) {
        console.error(`Error in "${name}" handler`, err);
      }
    }
  }
}
