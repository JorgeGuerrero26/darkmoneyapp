import { useMemo, useRef, useState } from "react";
import * as ImagePicker from "expo-image-picker";
import { Camera, Images } from "lucide-react-native";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import { MediaPickerPanel, MediaSourceOptions } from "@jorgeguerrero26/darkcompany-ui-native/controls/MediaPickerPanel";
import { SheetOverlay } from "@jorgeguerrero26/darkcompany-ui-native/controls/SheetOverlay";

import { useAuth } from "../../lib/auth-context";
import { removeStoragePaths, type AttachmentEntityType } from "../../lib/entity-attachments";
import { useIsOnline } from "../../hooks/useIsOnline";
import { uploadAttachmentImage } from "../../services/attachment-storage";
import { OfflineNotice } from "../ui/OfflineNotice";
import { useToast } from "../../hooks/useToast";
import { useWorkspace } from "../../lib/workspace-context";
import { useUserEntitlementQuery } from "../../services/queries/workspace-data";
import { Button } from "../ui/Button";
import { BottomSheet } from "../ui/BottomSheet";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { COLORS } from "../../constants/theme";

export type Attachment = {
  uri: string;
  storagePath?: string;
  isUploading?: boolean;
  uploadProgress?: number; // 0-100 while uploading
};

type Props = {
  movementId?: number;
  entranceAnimation?: "slide" | "springFade";
  entityType?: AttachmentEntityType;
  entityId?: number | null;
  attachments: Attachment[];
  onChange: (attachments: Attachment[]) => void;
  isHydratingExisting?: boolean;
  onRetryExisting?: () => void;
  /**
   * Tocar una miniatura para verla en grande. Sin esto la miniatura solo se puede borrar, que es
   * lo contrario de para qué se guarda un comprobante.
   */
  onPressAttachment?: (attachment: Attachment) => void;
  /**
   * Cómo se borra el archivo, cuando borrarlo es más que quitarlo de su carpeta.
   *
   * Un movimiento vinculado a un evento de una obligación tiene el comprobante espejado en la
   * carpeta del evento: quitarlo solo de un lado deja al otro con una copia huérfana.
   */
  onRemoveStoragePath?: (storagePath: string) => Promise<void>;
};

const MAX_ATTACHMENTS = 5;

export function AttachmentPicker({
  movementId,
  entranceAnimation,
  entityType = "movement",
  entityId,
  attachments,
  onChange,
  isHydratingExisting = false,
  onRetryExisting,
  onPressAttachment,
  onRemoveStoragePath,
}: Props) {
  const { activeWorkspaceId } = useWorkspace();
  const { profile } = useAuth();
  const { showToast, showErrorToast } = useToast();
  const queryClient = useQueryClient();
  const [uploading, setUploading] = useState(false);
  const [sourceSheetVisible, setSourceSheetVisible] = useState(false);
  const [pendingDeleteIndex, setPendingDeleteIndex] = useState<number | null>(null);
  const draftKeyRef = useRef(`${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  const resolvedEntityId = entityId ?? movementId ?? null;
  const entityLabel = entityType === "obligation-event" ? "evento" : "movimiento";
  const entitlementQuery = useUserEntitlementQuery(profile?.id ?? null, profile?.email ?? null);
  const canUploadAttachments = entitlementQuery.data?.proAccessEnabled ?? false;
  const isCheckingProAccess = Boolean(profile?.id) && entitlementQuery.isLoading && !entitlementQuery.data;
  const isUploadLocked = !isCheckingProAccess && !canUploadAttachments;
  // Sin internet no se puede subir: se dice en el propio formulario, igual que el bloqueo Pro (no en un aviso flotante).
  const isOnline = useIsOnline();

  const remainingSlots = MAX_ATTACHMENTS - attachments.length;
  const hasUploadingItems = uploading || attachments.some((attachment) => attachment.isUploading);

  const helperText = useMemo(() => {
    if (isCheckingProAccess) {
      return "Estamos comprobando si tu plan permite adjuntar comprobantes.";
    }
    if (isUploadLocked) {
      return "Los comprobantes e imágenes son una función exclusiva para usuarios Pro.";
    }
    if (isHydratingExisting && attachments.length === 0) {
      return `Buscando comprobantes ya guardados para este ${entityLabel}...`;
    }
    if (!resolvedEntityId) {
      return entityType === "obligation-event"
        ? "Se guardan junto al evento cuando termines de registrarlo."
        : "Se guardan junto al movimiento cuando termines de crearlo.";
    }
    if (attachments.length === 0) {
      return `Agrega boletas, tickets o fotos para dejar el ${entityLabel} mejor documentado.`;
    }
    return remainingSlots > 0
      ? `Puedes agregar ${remainingSlots} comprobante${remainingSlots === 1 ? "" : "s"} mas.`
      : `Ya alcanzaste el maximo de comprobantes para este ${entityLabel}.`;
  }, [attachments.length, entityLabel, entityType, isCheckingProAccess, isHydratingExisting, isUploadLocked, remainingSlots, resolvedEntityId]);

  function invalidateAttachmentQueries() {
    if (!activeWorkspaceId || !resolvedEntityId) return;
    if (entityType === "movement") {
      void queryClient.invalidateQueries({
        queryKey: ["movement-attachments", activeWorkspaceId, resolvedEntityId],
      });
    } else {
      void queryClient.invalidateQueries({
        queryKey: ["entity-attachments", activeWorkspaceId, entityType, resolvedEntityId],
      });
    }
    void queryClient.invalidateQueries({
      queryKey: ["entity-attachment-counts", activeWorkspaceId, entityType],
    });
  }

  /** Las fotos se suben en el momento de elegirlas: sin internet no se abre la cámara ni la galería (el aviso va dentro del formulario). */
  function requireInternet(): boolean {
    return onlineManager.isOnline();
  }

  async function pickFromGallery() {
    if (!requireInternet()) return;
    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (status !== "granted") {
      showToast("Se necesita acceso a la galería para adjuntar imágenes.", "warning");
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: "images",
      allowsMultipleSelection: true,
      base64: true,
      quality: 0.82,
      selectionLimit: remainingSlots,
      preferredAssetRepresentationMode:
        ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
    });

    if (result.canceled) return;

    await processSelectedAssets(result.assets);
  }

  async function pickFromCamera() {
    if (!requireInternet()) return;
    const { status } = await ImagePicker.requestCameraPermissionsAsync();
    if (status !== "granted") {
      showToast("Se necesita acceso a la cámara para tomar fotos.", "warning");
      return;
    }

    const result = await ImagePicker.launchCameraAsync({
      base64: true,
      quality: 0.82,
      preferredAssetRepresentationMode:
        ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
    });

    if (result.canceled) return;

    await processSelectedAssets([result.assets[0]]);
  }

  async function processSelectedAssets(assets: ImagePicker.ImagePickerAsset[]) {
    setUploading(true);
    const newAttachments: Attachment[] = [...attachments];
    let uploaded = false;

    for (const asset of assets) {
      const uri = asset.uri;
      const placeholder: Attachment = { uri, isUploading: true, uploadProgress: 0 };
      newAttachments.push(placeholder);
      onChange([...newAttachments]);

      try {
        const storagePath = await uploadAttachmentImage(asset, {
          activeWorkspaceId, entityType, resolvedEntityId, draftKey: draftKeyRef.current,
        }, (pct) => {
          const idx = newAttachments.findIndex((a) => a.uri === uri && a.isUploading);
          if (idx !== -1) {
            newAttachments[idx] = { ...newAttachments[idx], uploadProgress: pct };
            onChange([...newAttachments]);
          }
        });
        const index = newAttachments.findIndex((attachment) => attachment.uri === uri && attachment.isUploading);
        if (index !== -1) {
          newAttachments[index] = {
            uri,
            storagePath: storagePath ?? undefined,
            isUploading: false,
            uploadProgress: 100,
          };
          onChange([...newAttachments]);
          uploaded = true;
        }
      } catch (error) {
        const index = newAttachments.findIndex((attachment) => attachment.uri === uri && attachment.isUploading);
        if (index !== -1) {
          newAttachments.splice(index, 1);
        }
        onChange([...newAttachments]);
        console.warn("[AttachmentPicker] upload failed", {
          uri,
          mimeType: asset.mimeType,
          fileName: asset.fileName,
          error: error instanceof Error ? error.message : String(error),
        });
        showErrorToast("No se pudo subir el comprobante", error);
      }
    }

    setUploading(false);
    if (uploaded) invalidateAttachmentQueries();
  }

  function openDeleteConfirmation(index: number) {
    if (attachments[index]?.isUploading) return;
    setPendingDeleteIndex(index);
  }

  async function confirmDeleteAttachment() {
    const index = pendingDeleteIndex;
    setPendingDeleteIndex(null);
    if (index === null) return;

    const attachment = attachments[index];
    if (!attachment || attachment.isUploading) return;

    try {
      if (attachment.storagePath) {
        if (onRemoveStoragePath) await onRemoveStoragePath(attachment.storagePath);
        else await removeStoragePaths([attachment.storagePath]);
      }
      onChange(attachments.filter((_, attachmentIndex) => attachmentIndex !== index));
      if (activeWorkspaceId && resolvedEntityId) {
        invalidateAttachmentQueries();
      }
    } catch (error) {
      showErrorToast("No se pudo quitar el comprobante", error);
    }
  }

  async function handleSelectSource(source: "camera" | "gallery") {
    setSourceSheetVisible(false);
    if (source === "camera") {
      await pickFromCamera();
      return;
    }
    await pickFromGallery();
  }

  function handleOpenSourceSheet() {
    if (isCheckingProAccess) {
      showToast("Verificando acceso Pro. Intenta de nuevo en un momento.", "info");
      return;
    }
    if (isUploadLocked) {
      showToast("Adjuntar comprobantes es una función exclusiva Pro.", "warning");
      return;
    }
    if (!isOnline) return; // el botón ya está desactivado y el aviso está a la vista
    setSourceSheetVisible(true);
  }

  if (onRetryExisting && !uploading) {
    return (
      <Button
        label="Reintentar carga de comprobantes"
        disabled={!isOnline}
        onPress={onRetryExisting}
      />
    );
  }

  return (
    <>
      <MediaPickerPanel
        title="Comprobantes"
        countLabel={`${isHydratingExisting && attachments.length === 0 ? "..." : attachments.length} de ${MAX_ATTACHMENTS}`}
        items={attachments.map((attachment, index) => ({
          key: `${attachment.uri}-${index}`,
          uri: attachment.uri,
          status: attachment.isUploading ? `${attachment.uploadProgress ?? 0}%` : "Comprobante listo",
          progress: attachment.isUploading ? attachment.uploadProgress ?? 0 : undefined,
          onOpen: onPressAttachment && !attachment.isUploading ? () => onPressAttachment(attachment) : undefined,
          onRemove: !attachment.isUploading ? () => openDeleteConfirmation(index) : undefined,
        }))}
        helper={helperText}
        notice={(
          <OfflineNotice
            when={!isUploadLocked}
            message="Las fotos se suben en el momento de elegirlas. Guarda ahora y agrégalas después, cuando vuelva la conexión."
          />
        )}
        restriction={isUploadLocked ? {
          title: "Disponible con DarkMoney Pro",
          body: "Puedes seguir viendo los comprobantes existentes, pero adjuntar nuevos está reservado para usuarios Pro.",
        } : undefined}
        openLabel="Ver el comprobante"
        removeLabel="Eliminar adjunto"
        add={remainingSlots > 0 ? {
          label: isCheckingProAccess ? "Comprobando..." : isUploadLocked ? "Solo Pro" : !isOnline ? "Sin internet" : hasUploadingItems ? "Subiendo..." : "Agregar",
          caption: isUploadLocked ? "Desbloquea comprobantes" : undefined,
          busy: hasUploadingItems || isCheckingProAccess,
          disabled: hasUploadingItems || isCheckingProAccess || !isOnline,
          muted: hasUploadingItems || isUploadLocked || isCheckingProAccess || !isOnline,
          onPress: handleOpenSourceSheet,
        } : undefined}
      />

      <SheetOverlay
        visible={sourceSheetVisible}
        onRequestClose={() => setSourceSheetVisible(false)}
        render={(inline) => (
          <BottomSheet
            inline={inline}
            visible={sourceSheetVisible}
            onClose={() => setSourceSheetVisible(false)}
            title="Adjuntar imagen"
            snapHeight={0.48}
            entranceAnimation={entranceAnimation}
          >
            <MediaSourceOptions
              eyebrow="Comprobantes"
              title="Elige como quieres agregar la imagen"
              description="Puedes tomar una foto al instante o elegirla desde tu galeria."
              sources={[
                { key: "camera", icon: Camera, color: COLORS.primary, title: "Cámara", description: "Toma el comprobante sin salir del flujo.", onPress: () => void handleSelectSource("camera") },
                { key: "gallery", icon: Images, color: COLORS.gold, title: "Galeria", description: "Elige una imagen guardada en tu dispositivo.", onPress: () => void handleSelectSource("gallery") },
              ]}
            />
          </BottomSheet>
        )}
      />

      <SheetOverlay
        visible={pendingDeleteIndex !== null}
        onRequestClose={() => setPendingDeleteIndex(null)}
        render={(inline) => (
          <ConfirmDialog
            inline={inline}
            visible={pendingDeleteIndex !== null}
            entranceAnimation={entranceAnimation === "springFade" ? "springFade" : "fade"}
            title="Eliminar comprobante"
            body="Quitaremos esta imagen del movimiento actual."
            confirmLabel="Eliminar"
            cancelLabel="Cancelar"
            onCancel={() => setPendingDeleteIndex(null)}
            onConfirm={() => {
              void confirmDeleteAttachment();
            }}
          />
        )}
      />
    </>
  );
}
