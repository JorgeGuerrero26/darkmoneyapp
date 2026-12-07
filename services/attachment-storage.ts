import type { ImagePickerAsset } from "expo-image-picker";
import { File as ExpoFile } from "expo-file-system";
import { supabase, supabaseUrl, supabaseAnonKey } from "../lib/supabase";
import { SUPABASE_STORAGE_BUCKET } from "../constants/config";
import { buildEntityAttachmentDir, buildEntityAttachmentDraftDir, type AttachmentEntityType } from "../lib/entity-attachments";

function extensionFromMimeType(mimeType?: string | null): string {
  switch ((mimeType ?? "").toLowerCase()) {
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/heic":
      return "heic";
    case "image/heif":
      return "heif";
    case "image/jpeg":
    case "image/jpg":
    default:
      return "jpg";
  }
}

function getAssetExtension(asset: ImagePickerAsset): string {
  const fileName = asset.fileName?.trim();
  if (fileName) {
    const match = fileName.match(/\.([a-z0-9]+)$/i);
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  }
  return extensionFromMimeType(asset.mimeType);
}

function getAssetMimeType(asset: ImagePickerAsset): string {
  return asset.mimeType?.trim() || "image/jpeg";
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const normalized = base64.replace(/\s/g, "");
  const binary = globalThis.atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

export async function uploadAttachmentImage(
  asset: ImagePickerAsset,
  { activeWorkspaceId, entityType, resolvedEntityId, draftKey }: {
    activeWorkspaceId: number | null;
    entityType: AttachmentEntityType;
    resolvedEntityId: number | null;
    draftKey: string;
  },
  onProgress: (progress: number) => void,
): Promise<string | null> {
  if (!supabase || !activeWorkspaceId) return null;

  const uuid = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const extension = getAssetExtension(asset);
  const contentType = getAssetMimeType(asset);
  const basePath = resolvedEntityId != null
    ? buildEntityAttachmentDir(activeWorkspaceId, entityType, resolvedEntityId)
    : buildEntityAttachmentDraftDir(activeWorkspaceId, entityType, draftKey);
  const path = `${basePath}/${uuid}.${extension}`;

  let arrayBuffer: ArrayBuffer;
  try {
    const file = new ExpoFile(asset.uri);
    arrayBuffer = await file.arrayBuffer();
  } catch (fileReadError) {
    if (!asset.base64) throw fileReadError;
    arrayBuffer = base64ToArrayBuffer(asset.base64);
  }

  const { data: { session } } = await supabase.auth.getSession();
  const token = session?.access_token ?? supabaseAnonKey;
  const uploadUrl = `${supabaseUrl}/storage/v1/object/${SUPABASE_STORAGE_BUCKET}/${path}`;

  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    });
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        try {
          const body = JSON.parse(xhr.responseText) as { message?: string };
          reject(new Error(body.message ?? `Error ${xhr.status}`));
        } catch {
          reject(new Error(`Error ${xhr.status}`));
        }
      }
    };
    xhr.onerror = () => reject(new Error("Error de red al subir imagen."));
    xhr.open("POST", uploadUrl);
    xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.setRequestHeader("x-upsert", "false");
    xhr.send(arrayBuffer);
  });

  return path;
}
