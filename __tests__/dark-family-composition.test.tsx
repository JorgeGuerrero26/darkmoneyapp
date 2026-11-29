const { act, create } = require("react-test-renderer");
import { Text, View, StyleSheet, TouchableOpacity } from "react-native";
import { DatePickerInput, type DatePickerInputProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/DatePickerInput";
import { DateTimeCalendar } from "@jorgeguerrero26/darkcompany-ui-native/controls/DateTimeCalendar";
import { ScreenHeader } from "@jorgeguerrero26/darkcompany-ui-native/controls/ScreenHeader";
import { Toast } from "@jorgeguerrero26/darkcompany-ui-native/controls/Toast";
import { UndoNotice } from "@jorgeguerrero26/darkcompany-ui-native/controls/UndoNotice";

jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 20, bottom: 0, left: 0, right: 0 }) }));

let tree: ReturnType<typeof create>;
afterEach(() => { act(() => tree?.unmount()); });

it("uses the host reference day and delegates date presentation and cancellation", () => {
  const onChange = jest.fn();
  const Picker: DatePickerInputProps["Picker"] = (props) => <View testID="picker" {...props} />;
  act(() => { tree = create(<DatePickerInput label="Fecha" value="2026-01-01" today="2026-01-01" onChange={onChange} Picker={Picker} optional />); });
  const trigger = tree.root.findAll((node: any) => node.props.accessibilityLabel === "Fecha: Hoy")[0];
  act(() => trigger.props.onPress());
  expect(tree.root.findByProps({ testID: "picker" }).props).toMatchObject({ visible: true, today: "2026-01-01" });
  act(() => tree.root.findByProps({ testID: "picker" }).props.onClose());
  expect(onChange).not.toHaveBeenCalled();
  expect(tree.root.findByProps({ testID: "picker" }).props.visible).toBe(false);
  act(() => tree.root.findAll((node: any) => node.props.accessibilityLabel === "Quitar fecha")[0].props.onPress());
  expect(onChange).toHaveBeenCalledWith("");
});

it("resolves calendar shortcuts across the year using the host day", () => {
  const onChange = jest.fn();
  act(() => { tree = create(<DateTimeCalendar value="2026-01-01" today="2026-01-01" onChange={onChange} />); });
  const yesterday = tree.root.findAllByType(TouchableOpacity).find((node: any) => node.findAllByType(Text).some((text: any) => text.props.children === "Ayer"));
  act(() => yesterday.props.onPress());
  expect(onChange).toHaveBeenCalledWith("2025-12-31");
});

it("composes header metadata and badges without product providers", () => {
  act(() => { tree = create(<ScreenHeader title="Referencias" subtitle="Actualizado" metadata={<Text>Por enviar</Text>} badge={<Text>Plan</Text>} fullWidthMeta />); });
  expect(tree.root.findAllByType(Text).map((node: any) => node.props.children)).toEqual(["Referencias", "Por enviar", "Plan"]);
});

it("positions feedback below the host banner without reading product state", () => {
  act(() => { tree = create(<Toast config={{ type: "info", title: "Guardado" }} onHide={jest.fn()} topOffset={40} defaultDurationMs={3000} />); });
  const shell = tree.root.findAll((node: any) => node.props.accessibilityLiveRegion === "polite")[0];
  expect(StyleSheet.flatten(shell.props.style).top).toBe(68);
});

it("keeps the latest undo callback without restarting an unchanged notice", () => {
  const show = jest.fn();
  const first = jest.fn();
  const latest = jest.fn();
  act(() => { tree = create(<UndoNotice show={show} visible message="Eliminado" onUndo={first} durationMs={8000} />); });
  act(() => tree.update(<UndoNotice show={show} visible message="Eliminado" onUndo={latest} durationMs={8000} />));
  expect(show).toHaveBeenCalledTimes(1);
  expect(show.mock.calls[0][0].duration).toBe(8000);
  act(() => show.mock.calls[0][0].onUndo());
  expect(latest).toHaveBeenCalledTimes(1);
  expect(first).not.toHaveBeenCalled();
});
