/* Live updates (was Supabase realtime): every saved row is announced here, and each open browser
   is sent only the rows its person may read, in the same shape Supabase used. */
import { EventEmitter } from "node:events";
export const bus = new EventEmitter();
bus.setMaxListeners(0);
export const announce = (table, op, row, old) => bus.emit("change", { table, op, row, old });
