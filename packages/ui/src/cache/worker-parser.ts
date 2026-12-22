// Parse many notes in a Web Worker; falls back to the main thread if workers are unavailable.

import { type CachedMetadata, extractMetadata } from "@tessera-notes/markdown";

let worker: Worker | null | undefined;
let nextId = 0;
const waiting = new Map<number, (metas: CachedMetadata[]) => void>();

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = new Worker(new URL("./parse.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<{ id: number; metas: CachedMetadata[] }>) => {
      waiting.get(e.data.id)?.(e.data.metas);
      waiting.delete(e.data.id);
    };
    worker.onerror = () => {
      worker = null;
    };
  } catch {
    worker = null;
  }
  return worker;
}

export function parseManyInWorker(texts: string[]): Promise<CachedMetadata[]> {
  const w = getWorker();
  if (!w) return Promise.resolve(texts.map((t) => extractMetadata(t)));
  const id = ++nextId;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    w.postMessage({ id, texts });
  });
}
