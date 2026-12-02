import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { createTaskCoalescer } from "@jorgeguerrero26/darkcompany-core";

const scheduleInvalidation = createTaskCoalescer();
const scheduleTask = createTaskCoalescer();

/**
 * Agrupa invalidaciones iguales que llegan en ráfaga (p. ej. volver a la app y un push). La invalidación
 * conserva el comportamiento autoritativo de React Query: si había una refetch anterior que pudo
 * empezar antes del evento, se reemplaza para no aceptar una respuesta ya obsoleta.
 */
export function scheduleQueryInvalidation(
  queryClient: QueryClient,
  queryKey: QueryKey,
  delayMs = 200,
): void {
  scheduleInvalidation(queryClient, JSON.stringify(queryKey), () => queryClient.invalidateQueries({ queryKey }), delayMs);
}

/** Ejecuta una sola tarea trailing para una r?faga (p. ej. refresco selectivo del snapshot). */
export function scheduleCoalescedTask(
  owner: object,
  key: string,
  task: () => void | Promise<void>,
  delayMs = 200,
): void {
  scheduleTask(owner, key, task, delayMs);
}
