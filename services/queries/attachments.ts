import { useQuery } from "@tanstack/react-query";

import { useAuth } from "../../lib/auth-context";
import { STALE } from "../../lib/query-client";
import { SUPABASE_STORAGE_BUCKET } from "../../constants/config";
import {
  buildEntityAttachmentDir,
  type AttachmentEntityType,
} from "../../lib/entity-attachments";
import { countEntityAttachmentsById } from "../../lib/entity-attachment-counts";
import { supabase } from "../../lib/supabase";

export type EntityAttachmentFile = {
  filePath: string;
  fileName: string;
  signedUrl: string;
  mimeType?: string | null;
  sizeBytes?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
};

export type MovementAttachmentFile = EntityAttachmentFile;
export type EntityAttachmentCounts = Record<number, number>;

async function fetchEntityAttachments(
  workspaceId: number,
  entityType: AttachmentEntityType,
  entityId: number,
): Promise<EntityAttachmentFile[]> {
  if (!supabase) throw new Error("Supabase no esta configurado.");

  const folderPath = buildEntityAttachmentDir(workspaceId, entityType, entityId);
  const { data: files, error: listError } = await supabase.storage
    .from(SUPABASE_STORAGE_BUCKET)
    .list(folderPath, { limit: 20 });

  if (listError) throw listError;

  if (!files) throw new Error("No se pudo completar el listado de comprobantes.");
  const visibleFiles = files
    .filter((item) => item.name && !item.name.endsWith("/"))
    .sort((a, b) => {
      const aTime = a.updated_at ?? a.created_at ?? "";
      const bTime = b.updated_at ?? b.created_at ?? "";
      return bTime.localeCompare(aTime) || b.name.localeCompare(a.name);
    });

  if (visibleFiles.length === 0) return [];

  const filePaths = visibleFiles.map((item) => `${folderPath}/${item.name}`);
  const { data: signedUrls, error: signedError } = await supabase.storage
    .from(SUPABASE_STORAGE_BUCKET)
    .createSignedUrls(filePaths, 60 * 60);

  if (signedError) throw signedError;

  return visibleFiles.map((item, index): EntityAttachmentFile => {
    const signedUrl = signedUrls?.[index]?.signedUrl;
    if (!signedUrl) throw new Error("No se pudo consultar un comprobante.");
    return {
      filePath: filePaths[index],
      fileName: item.name,
      signedUrl,
      mimeType: item.metadata?.mimetype ?? null,
      sizeBytes: item.metadata?.size ? Number(item.metadata.size) : null,
      createdAt: item.created_at ?? null,
      updatedAt: item.updated_at ?? null,
    };
  });
}

async function fetchEntityAttachmentCounts(
  workspaceId: number,
  entityType: AttachmentEntityType,
): Promise<EntityAttachmentCounts> {
  if (!supabase) throw new Error("Supabase no esta configurado.");
  const rootPrefix = `${workspaceId}/${entityType}`;
  const storage = supabase.storage.from(SUPABASE_STORAGE_BUCKET);
  const counts: EntityAttachmentCounts = {};
  const cursors = new Set<string>();
  const seen = new Set<string>();
  let cursor: string | undefined;

  do {
    const { data, error } = await storage.listV2({
      prefix: `${rootPrefix}/`,
      cursor,
      limit: 1000,
      with_delimiter: false,
    });
    if (error) throw error;
    if (!data) throw new Error("No se pudo consultar los comprobantes.");
    countEntityAttachmentsById(rootPrefix, data.objects, counts, seen);
    if (!data.hasNext) return counts;
    if (!data.nextCursor || cursors.has(data.nextCursor)) {
      throw new Error("No se pudo completar el conteo de comprobantes.");
    }
    cursor = data.nextCursor;
    cursors.add(cursor);
  } while (cursor);
  return counts;
}

// Las lecturas admiten un único reintento diferido. Nunca se reintenta un rechazo de permisos.
function retryStorageRead(attempt: number, error: unknown) {
  if (attempt !== 0 || !error || typeof error !== "object") return false;
  const e = error as { status?: unknown; statusCode?: unknown; code?: string; message?: string };
  const status = Number(e.status ?? e.statusCode);
  if (status) return status === 408 || status === 429 || (status >= 500 && status < 600);
  return e.code === "database_timeout" || /network request failed|failed to fetch|timed? ?out/i.test(e.message ?? "");
}

const readOptions = {
  // La opción global conserva el dato anterior al cambiar de clave, incluso las URL firmadas.
  placeholderData: () => undefined,
  staleTime: STALE.short,
  retry: retryStorageRead,
  retryDelay: 1_500,
  meta: { uxBlocking: false },
};

function useAttachmentUser() {
  const { session, profile } = useAuth();
  return session?.user.id === profile?.id ? profile?.id : undefined;
}

export function useEntityAttachmentsQuery(
  workspaceId?: number | null,
  entityType?: AttachmentEntityType | null,
  entityId?: number | null,
) {
  const user = useAttachmentUser();
  return useQuery({
    ...readOptions,
    // Mantener los prefijos de invalidación que se usan al adjuntar, eliminar o copiar.
    queryKey: entityType === "movement"
      ? ["movement-attachments", workspaceId ?? null, entityId ?? null, user]
      : ["entity-attachments", workspaceId ?? null, entityType ?? null, entityId ?? null, user],
    queryFn: async (): Promise<EntityAttachmentFile[]> => {
      if (!user || !workspaceId || !entityType || !entityId) return [];
      return fetchEntityAttachments(workspaceId, entityType, entityId);
    },
    enabled: Boolean(user && workspaceId && entityType && entityId),
  });
}

export function useObligationEventAttachmentsQuery(
  workspaceId?: number | null,
  eventId?: number | null,
) {
  return useEntityAttachmentsQuery(workspaceId, "obligation-event", eventId);
}

// Los conteos son por espacio, no por página. Los IDs solo habilitan la primera lectura.
function useAttachmentCounts(
  type: AttachmentEntityType,
  workspaceId: number | null | undefined,
  ids: number[] | null | undefined,
  enabled: boolean,
) {
  const user = useAttachmentUser();
  const hasIds = ids?.some((id) => Number.isSafeInteger(id) && id > 0);
  return useQuery({
    ...readOptions,
    queryKey: ["entity-attachment-counts", workspaceId ?? null, type, user],
    queryFn: async (): Promise<EntityAttachmentCounts> => {
      if (!user || !workspaceId) return {};
      return fetchEntityAttachmentCounts(workspaceId, type);
    },
    enabled: Boolean(enabled && user && workspaceId && hasIds),
    // El indicador es accesorio. No repetir automáticamente el listado de todo el espacio.
    retry: false,
  });
}

export function useObligationEventAttachmentCountsQuery(
  workspaceId?: number | null,
  eventIds?: number[] | null,
) {
  return useAttachmentCounts("obligation-event", workspaceId, eventIds, true);
}

export function useMovementAttachmentCountsQuery(
  workspaceId?: number | null,
  movementIds?: number[] | null,
  enabled = true,
) {
  return useAttachmentCounts("movement", workspaceId, movementIds, enabled);
}

export function useMovementAttachmentsQuery(
  workspaceId?: number | null,
  movementId?: number | null,
) {
  return useEntityAttachmentsQuery(workspaceId, "movement", movementId);
}
