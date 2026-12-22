// Parses notes off the main thread while a vault is indexed.

import { extractMetadata } from "@tessera-notes/markdown";

self.onmessage = (e: MessageEvent<{ id: number; texts: string[] }>) => {
  const { id, texts } = e.data;
  const metas = texts.map((t) => extractMetadata(t));
  (self as unknown as Worker).postMessage({ id, metas });
};
