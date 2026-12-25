// Settings files that sync writes are not vault files, and where nothing
// watches the disk (Android) the app would not see them change: the running
// app would keep the old settings, and its next save would write them back.

import type { ConfigStore } from "@tessera-notes/core";

interface ConfigWrites {
  on(event: "config-written", cb: (...args: unknown[]) => void): () => void;
}

/** Load every settings file the engine reports written, moved or removed
 * again into `config`. Returns a function that stops following. */
export function followConfigWrites(engine: ConfigWrites, config: ConfigStore): () => void {
  const prefix = config.configDir + "/";
  return engine.on("config-written", (path) => {
    if (typeof path !== "string" || !path.startsWith(prefix)) return;
    void config.changedOnDisk(path.slice(prefix.length));
  });
}
