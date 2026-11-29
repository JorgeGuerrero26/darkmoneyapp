import { appendBounded as append } from "@jorgeguerrero26/darkcompany-core";

// Product policy: keep the latest 40 pending records.
export const MAX_PENDING_LOGS = 40;
export function appendBounded<T>(queue: T[], row: T, max: number = MAX_PENDING_LOGS): T[] {
  return append(queue, row, max);
}
