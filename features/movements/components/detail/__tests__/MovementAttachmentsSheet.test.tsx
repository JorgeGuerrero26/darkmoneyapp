import React from "react";
import { Image } from "react-native";
import { MovementAttachmentsSheet } from "../MovementAttachmentsSheet";
import { AttachmentPicker } from "../../../../../components/domain/AttachmentPicker";
import { BottomSheet } from "../../../../../components/ui/BottomSheet";

const { create, act } = require("react-test-renderer");
jest.mock("../../../../../components/ui/BottomSheet", () => ({ BottomSheet: "Sheet" }));
jest.mock("../../../../../components/domain/AttachmentPicker", () => ({ AttachmentPicker: "Picker" }));

it("renueva una vista previa firmada y cerrar sin cambios no requiere otra consulta", () => {
  const onClose = jest.fn(), retry = jest.fn();
  const content = (url: string, failed = false) => (
    <MovementAttachmentsSheet
      visible workspaceId={1} movementId={5} onClose={onClose} loading={false}
      existing={[{ filePath: "1/movement/5/file.jpg", fileName: "file.jpg", signedUrl: url }]}
      onRetry={failed ? retry : undefined}
      onRemoveStoragePath={async () => {}}
    />
  );
  let tree: ReturnType<typeof create>;
  act(() => { tree = create(content("local://one", true)); });
  act(() => tree.root.findByType(AttachmentPicker).props.onRetryExisting());
  expect(retry).toHaveBeenCalledTimes(1);
  act(() => tree.update(content("local://one")));
  const picker = tree.root.findByType(AttachmentPicker).props;
  act(() => picker.onPressAttachment(picker.attachments[0]));
  expect(tree.root.findByType(Image).props.source.uri).toBe("local://one");
  act(() => tree.update(content("local://two")));
  expect(tree.root.findByType(Image).props.source.uri).toBe("local://two");
  act(() => tree.root.findByType(BottomSheet).props.onClose());
  expect(onClose).toHaveBeenCalledTimes(1);
  act(() => tree.unmount());
});
