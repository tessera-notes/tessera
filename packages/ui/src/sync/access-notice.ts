import type { Access } from "./sync-controller.svelte";

export const ACCESS_NOTICE: Record<Exclude<Access, "edit">, string> = {
  read: "Read-only: you can view this shared vault but not edit it.",
  pending: "Waiting for the owner to approve your access.",
};
