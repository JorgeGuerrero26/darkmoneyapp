export type StorageAttachmentObject = {
  key?: string | null;
  name?: string | null;
};

/**
 * Convierte el listado plano de Storage en contadores por entidad. `listV2`
 * normalmente entrega `key`; `name` queda como respaldo para servidores que
 * devuelvan la ruta completa ahi.
 */
export function countEntityAttachmentsById(
  rootPrefix: string,
  objects: readonly StorageAttachmentObject[],
  counts: Record<number, number> = {},
  seen = new Set<string>(),
): Record<number, number> {
  const normalizedRoot = rootPrefix.replace(/^\/+|\/+$/g, "");
  const marker = `${normalizedRoot}/`;
  // Se conservan solo las rutas para evitar duplicados entre páginas.

  for (const object of objects) {
    const rawPath = object.key ?? object.name ?? "";
    const normalizedPath = rawPath.replace(/^\/+/, "");
    const path = normalizedPath.replace(/^receipts\//, "");
    if (!path.startsWith(marker) || seen.has(path)) continue;
    const relativePath = path.slice(marker.length);

    const separatorIndex = relativePath.indexOf("/");
    if (separatorIndex <= 0 || separatorIndex === relativePath.length - 1) continue;

    const entityIdText = relativePath.slice(0, separatorIndex);
    if (!/^\d+$/.test(entityIdText)) continue;
    const entityId = Number(entityIdText);
    if (!Number.isSafeInteger(entityId) || entityId <= 0) continue;

    seen.add(path);
    counts[entityId] = (counts[entityId] ?? 0) + 1;
  }

  return counts;
}
