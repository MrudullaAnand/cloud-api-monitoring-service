// dynalite ships no TypeScript types; this is the small part we use.
declare module "dynalite" {
  import type { Server } from "node:http";

  interface DynaliteOptions {
    createTableMs?: number;
    deleteTableMs?: number;
    updateTableMs?: number;
    path?: string; // omit to keep everything in memory
  }

  export default function dynalite(options?: DynaliteOptions): Server;
}
