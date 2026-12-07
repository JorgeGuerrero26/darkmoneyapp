import { Modal, StyleSheet, View } from "react-native";
import type { EdgeInsets } from "react-native-safe-area-context";
import { MediaPreview } from "@jorgeguerrero26/darkcompany-ui-native/controls/MediaPreview";

import type { EntityAttachmentFile } from "../../services/queries/attachments";

type Props = {
  visible: boolean;
  attachments: EntityAttachmentFile[];
  onClose: () => void;
  insets?: Partial<EdgeInsets>;
  title?: string;
  initialPath?: string | null;
  onDeleteAttachment?: (attachment: EntityAttachmentFile) => Promise<void> | void;
  deletingAttachmentPath?: string | null;
  isLoading?: boolean;
  inline?: boolean;
};

const labels = {
  noItem: "Sin comprobantes",
  selectedCount: (count: number) => `${count} comprobante${count === 1 ? "" : "s"} seleccionado${count === 1 ? "" : "s"}`,
  removeSelected: "Eliminar comprobantes seleccionados",
  removeOne: "Eliminar comprobante",
  remove: "Eliminar",
  cancelSelection: "Cancelar seleccion",
  cancel: "Cancelar",
  close: "Cerrar",
  zoomHint: "Pellizca con dos dedos para acercar o alejar.",
  selectionHint: "Toca los comprobantes para marcarlos o quitarlos de la seleccion.",
  longPressHint: "Manten presionado un comprobante para seleccionar uno o varios y eliminarlos.",
  empty: "Este registro no tiene comprobantes visibles.",
  deleteDialog: (count: number) => count === 1 ? {
    title: "Eliminar comprobante", body: "Este comprobante se eliminara del bucket y de esta vista.",
  } : {
    title: "Eliminar comprobantes", body: `Se eliminaran ${count} comprobantes del bucket y de esta vista.`,
  },
};

export function AttachmentPreviewModal({
  visible, attachments, onClose, insets, title = "Comprobantes", initialPath,
  onDeleteAttachment, deletingAttachmentPath, isLoading, inline = false,
}: Props) {
  return (
    <MediaPreview
      visible={visible}
      items={attachments.map(({ filePath, fileName, signedUrl }) => ({ id: filePath, label: fileName, uri: signedUrl }))}
      onClose={onClose}
      insets={insets}
      title={title}
      labels={labels}
      initialId={initialPath}
      onDeleteItem={onDeleteAttachment ? (id) => {
        const attachment = attachments.find((item) => item.filePath === id);
        if (attachment) return onDeleteAttachment(attachment);
      } : undefined}
      deletingId={deletingAttachmentPath}
      loading={isLoading}
      renderHost={(content, onRequestClose) => inline
        ? (visible ? <View style={styles.inline} accessibilityViewIsModal>{content}</View> : null)
        : <Modal visible={visible} transparent animationType="fade" onRequestClose={onRequestClose}>{content}</Modal>}
    />
  );
}

const styles = StyleSheet.create({
  inline: { ...StyleSheet.absoluteFillObject, zIndex: 30, elevation: 30 },
});
