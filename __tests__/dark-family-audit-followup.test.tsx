import { useState } from "react";
import { Modal, Text, TextInput, TouchableOpacity, View } from "react-native";
import { BottomSheet } from "@jorgeguerrero26/darkcompany-ui-native/controls/BottomSheet";
import { InlineSelectField } from "@jorgeguerrero26/darkcompany-ui-native/controls/InlineSelectField";
import { SheetOverlay } from "@jorgeguerrero26/darkcompany-ui-native/controls/SheetOverlay";
import { SearchableSelectSheet } from "../components/ui/SearchableSelectSheet";

const { act, create } = require("react-test-renderer");
let tree: ReturnType<typeof create> | undefined;

jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

it("presents a control's overlay inside the original Modal and closes the top layer first", () => {
  const closeParent = jest.fn();
  function Fixture() {
    const [show, setShow] = useState(true);
    return (
      <BottomSheet visible title="Formulario" onClose={closeParent}>
        <SheetOverlay
          visible={show}
          onRequestClose={() => setShow(false)}
          render={(inline) => (
            <BottomSheet inline={inline} visible title="Adjuntar imagen" onClose={() => setShow(false)}>
              <View testID="source-options" />
            </BottomSheet>
          )}
        />
      </BottomSheet>
    );
  }
  act(() => { tree = create(<Fixture />); });
  expect(tree!.root.findAllByType(Modal)).toHaveLength(1);
  expect(tree!.root.findAllByProps({ testID: "source-options" }).length).toBeGreaterThan(0);
  act(() => tree!.root.findByType(Modal).props.onRequestClose());
  expect(tree!.root.findAllByProps({ testID: "source-options" })).toHaveLength(0);
  expect(closeParent).not.toHaveBeenCalled();
  act(() => tree!.root.findByType(Modal).props.onRequestClose());
  expect(closeParent).toHaveBeenCalledTimes(1);
});

it("expands the inline choice field in place and returns the selected value with its type", () => {
  const onChange = jest.fn();
  act(() => {
    tree = create(
      <InlineSelectField<number | string>
        label="Origen"
        value={0}
        options={[{ label: "Número", value: 0 }, { label: "Texto", value: "0" }]}
        footer={<TextInput testID="custom" />}
        onChange={onChange}
      />,
    );
  });
  act(() => tree!.root.findByType(TouchableOpacity).props.onPress());
  expect(tree!.root.findAllByType(Modal)).toHaveLength(0);
  expect(tree!.root.findByType(TextInput).props.testID).toBe("custom");
  const rows = tree!.root.findAllByType(TouchableOpacity);
  const numeric = rows.find((row: { props: { accessibilityLabel?: string } }) => row.props.accessibilityLabel === "Número");
  const textual = rows.find((row: { props: { accessibilityLabel?: string } }) => row.props.accessibilityLabel === "Texto");
  expect(numeric?.props.accessibilityState.selected).toBe(true);
  expect(textual?.props.accessibilityState.selected).toBe(false);
  act(() => textual?.props.onPress());
  expect(onChange).toHaveBeenCalledWith("0");
  expect(tree!.root.findAllByType(TextInput)).toHaveLength(0);
});

it("lets the product keep a custom standalone host when using shared option rows", () => {
  const onChange = jest.fn();
  const onClose = jest.fn();
  act(() => {
    tree = create(
      <SearchableSelectSheet<number | null>
        visible
        title="Cuenta predeterminada"
        options={[{ value: 0, label: "Caja", description: "PEN" }]}
        value={null}
        onChange={onChange}
        onClose={onClose}
        searchable={false}
        optionVariant="stacked"
        renderStandalone={({ title, children }) => <View><Text>{title}</Text>{children}</View>}
      />,
    );
  });
  expect(tree!.root.findAllByType(Modal)).toHaveLength(0);
  const row = tree!.root.findByType(TouchableOpacity);
  expect(row.props.accessibilityLabel).toBe("Caja");
  act(() => row.props.onPress());
  expect(onChange).toHaveBeenCalledWith(0);
  expect(onClose).toHaveBeenCalledTimes(1);
});
