import React from "react";
import { Modal, TextInput, TouchableOpacity, View } from "react-native";
import { SelectSheet, type SelectOption, type SelectSheetProps } from "@jorgeguerrero26/darkcompany-ui-native";
import { COLORS, FONT_FAMILY, RADIUS } from "../constants/theme";

const { act, create } = require("react-test-renderer");
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
type Value = string | number | null;
let renderer: ReturnType<typeof create>;
const options: SelectOption<Value>[] = [{ value: null, label: "Ninguna" }, { value: 0, label: "Cero" }, { value: 7, label: "Perú", meta: "Crédito" }, { value: "7", label: "Texto siete", disabled: true }];
const onChange = jest.fn();
const onClose = jest.fn();
const base: SelectSheetProps<Value> = { title: "Cuenta", visible: true, inline: true, options, value: null, onChange, onClose };
beforeEach(() => jest.clearAllMocks());
afterEach(async () => { if (renderer) await act(async () => renderer.unmount()); });
async function mount(props: SelectSheetProps<Value> = base) { await act(async () => { renderer = create(<SelectSheet {...props} />); }); }
function option(label: string) { return renderer.root.findAllByType(TouchableOpacity).find((node: any) => node.props.accessibilityLabel === label)!; }

it.each([7, 8, 11])("aplica el umbral de búsqueda de familia con %i opciones", async (count) => {
  await mount({ ...base, options: Array.from({ length: count }, (_, i) => ({ value: i, label: String(i) })) });
  expect(renderer.root.findAllByType(TextInput)).toHaveLength(count > 7 ? 1 : 0);
});
it.each([[null, "Ninguna"], [0, "Cero"], [7, "Perú"]] as const)("conserva el tipo de %s al elegir", async (value, label) => {
  await mount();
  await act(async () => option(label).props.onPress());
  expect(onChange).toHaveBeenCalledWith(value);
  expect(onClose).toHaveBeenCalledTimes(1);
});
it("busca metadatos sin acentos y reinicia la búsqueda al cerrar desde el padre", async () => {
  await mount({ ...base, searchable: true });
  await act(async () => renderer.root.findByType(TextInput).props.onChangeText("credito"));
  expect(option("Perú")).toBeDefined();
  expect(option("Cero")).toBeUndefined();
  await act(async () => renderer.update(<SelectSheet {...base} searchable visible={false} />));
  await act(async () => renderer.update(<SelectSheet {...base} searchable />));
  expect(renderer.root.findByType(TextInput).props.value).toBe("");
  expect(option("Cero")).toBeDefined();
});
it("rechaza opciones deshabilitadas y conserva el Modal anfitrión", async () => {
  await mount();
  await act(async () => option("Texto siete").props.onPress());
  expect(onChange).not.toHaveBeenCalled();
  expect(renderer.root.findAllByType(Modal)).toHaveLength(0);
});
it("permite selección múltiple sin cerrar hasta Listo", async () => {
  await mount({ ...base, multiple: true, value: [null], onChange });
  await act(async () => option("Cero").props.onPress());
  expect(onChange).toHaveBeenCalledWith([null, 0]);
  expect(onClose).not.toHaveBeenCalled();
  const done = renderer.root.findAllByType(TouchableOpacity).find((node: any) => node.findAllByType(require("react-native").Text).some((text: any) => text.props.children === "Listo"));
  await act(async () => done.props.onPress());
  expect(onClose).toHaveBeenCalledTimes(1);
});
it("delega el modo standalone al host sin abrir un segundo Modal", async () => {
  const host = jest.fn(({ children }) => <View testID="host">{children}</View>);
  await mount({ ...base, inline: false, renderStandalone: host });
  expect(host).toHaveBeenCalledWith(expect.objectContaining({ title: "Cuenta", visible: true }));
  expect(renderer.root.findAllByType(Modal)).toHaveLength(0);
});
it("ofrece acción de vacío y no presenta opciones durante la carga", async () => {
  const empty = jest.fn();
  await mount({ ...base, options: [], emptyAction: { label: "Crear", onPress: empty } });
  const action = renderer.root.findAllByType(TouchableOpacity).find((node: any) => node.findAllByType(require("react-native").Text).some((text: any) => text.props.children === "Crear"));
  await act(async () => action.props.onPress());
  expect(empty).toHaveBeenCalledWith("");
  await act(async () => renderer.update(<SelectSheet {...base} loading />));
  expect(option("Cero")).toBeUndefined();
});
it("conserva colores financieros y tipografía al compartir tokens neutros", () => {
  expect(COLORS.primary).toBe("#86CE96");
  expect(COLORS.action).toBe("#F4F1EC");
  expect(COLORS.income).toBe("#86CE96");
  expect(COLORS.expense).toBe("#E2A07E");
  expect(RADIUS.md).toBe(8);
  expect(FONT_FAMILY.body).toBe("IBMPlexSans_400Regular");
});
