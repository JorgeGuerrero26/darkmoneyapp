const { act, create } = require("react-test-renderer");
import { InteractionManager, Text, TouchableOpacity, View } from "react-native";
import { Check } from "lucide-react-native";
import { DismissibleNotice, ErrorBoundary, NetworkStatusBanner, SmartSuggestion, SmartSuggestionPending } from "@jorgeguerrero26/darkcompany-ui-native/feedback";
import { ContextSelector, type ContextSelectorHostProps } from "@jorgeguerrero26/darkcompany-ui-native/navigation";
import { FeatureBadge, FeatureNoticeActions, FeatureNoticeContent } from "@jorgeguerrero26/darkcompany-ui-native/overlays";
import { useAfterFirstPaint, useHaptics } from "@jorgeguerrero26/darkcompany-ui-native/hooks";
import * as Haptics from "expo-haptics";

jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 20, bottom: 0, left: 0, right: 0 }) }));
jest.mock("expo-haptics", () => ({
  impactAsync: jest.fn(), notificationAsync: jest.fn(), selectionAsync: jest.fn(),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium" },
  NotificationFeedbackType: { Success: "success", Error: "error", Warning: "warning" },
}));

let tree: ReturnType<typeof create>;
afterEach(() => { act(() => tree?.unmount()); jest.useRealTimers(); jest.restoreAllMocks(); });
const texts = () => tree.root.findAllByType(Text).map((node: any) => node.props.children);

it("renders and applies a suggestion without product providers", () => {
  const apply = jest.fn();
  act(() => { tree = create(<SmartSuggestion label="Referencia" detail="Sugerencia" onApply={apply} />); });
  const button = tree.root.findAll((node: any) => node.props?.accessibilityLabel === "Usar Referencia" && typeof node.props?.onPress === "function")[0];
  act(() => button.props.onPress());
  expect(apply).toHaveBeenCalledTimes(1);
});

it("delays pending suggestions and cancels the timer on unmount", () => {
  jest.useFakeTimers();
  act(() => { tree = create(<SmartSuggestionPending label="Revisando" delayMs={100} />); });
  expect(tree.toJSON()).toBeNull();
  act(() => { jest.advanceTimersByTime(100); });
  expect(texts()).toContain("Revisando");
  act(() => { tree.update(<SmartSuggestionPending key="another" label="Otro" delayMs={100} />); });
  act(() => tree.unmount());
  expect(jest.getTimerCount()).toBe(0);
});

it("catches, reports and recovers from a child error using a host callback", () => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  const report = jest.fn();
  let fail = true;
  function Child() { if (fail) throw new Error("controlled failure"); return <Text>Recovered</Text>; }
  act(() => { tree = create(<ErrorBoundary onError={report}><Child /></ErrorBoundary>); });
  expect(report).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ componentStack: expect.any(String) }));
  fail = false;
  act(() => tree.root.findByType(TouchableOpacity).props.onPress());
  expect(texts()).toEqual(["Recovered"]);
});

it("keeps feature branding and actions supplied by the host", () => {
  const open = jest.fn();
  act(() => { tree = create(<>
    <FeatureNoticeContent title="Área privada" description="Contenido del producto" badge={<FeatureBadge label="EQUIPO" color="white" backgroundColor="black" />} />
    <FeatureNoticeActions primary={{ label: "Continuar", accessibilityLabel: "Continuar", icon: Check, onPress: open }} />
  </>); });
  expect(texts()).toContain("EQUIPO");
  expect(texts().join(" ")).not.toMatch(/DarkMoney|PRO/);
  act(() => tree.root.findAll((node: any) => node.props?.accessibilityLabel === "Continuar" && typeof node.props?.onPress === "function")[0].props.onPress());
  expect(open).toHaveBeenCalledTimes(1);
});

const renderHost = ({ visible, children }: ContextSelectorHostProps) => visible ? <View testID="context-host">{children}</View> : null;
it("preserves numeric and string context identifiers and closes its host after selection", () => {
  const select = jest.fn();
  act(() => { tree = create(<ContextSelector<string | number> activeOption={{ id: 7, name: "Numeric" }}
    options={[{ id: 7, name: "Numeric" }, { id: "7", name: "Text" }]} title="Contexts" onSelect={select} renderHost={renderHost} />); });
  act(() => tree.root.findAll((node: any) => node.props?.accessibilityLabel === "Numeric" && typeof node.props?.onPress === "function")[0].props.onPress());
  act(() => tree.root.findAll((node: any) => node.props?.accessibilityLabel === "Text" && typeof node.props?.onPress === "function")[0].props.onPress());
  expect(select).toHaveBeenLastCalledWith("7");
  expect(tree.root.findAllByProps({ testID: "context-host" })).toHaveLength(0);
  act(() => tree.root.findAll((node: any) => node.props?.accessibilityLabel === "Numeric" && typeof node.props?.onPress === "function")[0].props.onPress());
  act(() => tree.root.findAll((node: any) => node.props?.accessibilityLabel === "Numeric" && typeof node.props?.onPress === "function").at(-1).props.onPress());
  expect(select).toHaveBeenLastCalledWith(7);
});

it("does not request a host for a single context", () => {
  const host = jest.fn(renderHost);
  act(() => { tree = create(<ContextSelector activeOption={{ id: 1, name: "Only" }} options={[{ id: 1, name: "Only" }]} title="Contexts" onSelect={jest.fn()} renderHost={host} />); });
  expect(texts()).toEqual(["Only"]);
  expect(host).not.toHaveBeenCalled();
});

it("reports visible banner height and releases its offset when hidden or unmounted", () => {
  const height = jest.fn();
  const props = { visible: true, busy: false, message: "Sin red", onHeightChange: height };
  act(() => { tree = create(<NetworkStatusBanner {...props} />); });
  const pill = tree.root.findAll((node: any) => typeof node.props.onLayout === "function")[0];
  act(() => pill.props.onLayout({ nativeEvent: { layout: { height: 33 } } }));
  expect(height).toHaveBeenLastCalledWith(33);
  act(() => tree.update(<NetworkStatusBanner {...props} visible={false} />));
  expect(height).toHaveBeenLastCalledWith(0);
  act(() => tree.update(<NetworkStatusBanner {...props} />));
  expect(height).toHaveBeenLastCalledWith(33);
  act(() => tree.unmount());
  expect(height).toHaveBeenLastCalledWith(0);
});

it("dismisses a host message without notification-domain dependencies", () => {
  const dismiss = jest.fn();
  act(() => { tree = create(<DismissibleNotice message="Información" onDismiss={dismiss} />); });
  act(() => tree.root.findAll((node: any) => node.props?.accessibilityLabel === "Cerrar aviso" && typeof node.props?.onPress === "function")[0].props.onPress());
  expect(dismiss).toHaveBeenCalledTimes(1);
});

it("uses the platform haptic driver", () => {
  let driver: ReturnType<typeof useHaptics>;
  function Probe() { driver = useHaptics(); return null; }
  act(() => { tree = create(<Probe />); });
  driver!.light(); driver!.success(); driver!.selection();
  expect(Haptics.impactAsync).toHaveBeenCalledWith(Haptics.ImpactFeedbackStyle.Light);
  expect(Haptics.notificationAsync).toHaveBeenCalledWith(Haptics.NotificationFeedbackType.Success);
  expect(Haptics.selectionAsync).toHaveBeenCalled();
});

it("defers secondary work and cancels the native interaction task on unmount", () => {
  const cancel = jest.fn();
  const interaction = jest.spyOn(InteractionManager, "runAfterInteractions").mockReturnValue({ cancel, then: jest.fn(() => Promise.resolve()), done: jest.fn() });
  function Probe() { return <Text>{useAfterFirstPaint() ? "ready" : "waiting"}</Text>; }
  act(() => { tree = create(<Probe />); });
  expect(texts()).toEqual(["waiting"]);
  act(() => (interaction.mock.calls[0][0] as () => void)());
  expect(texts()).toEqual(["ready"]);
  act(() => tree.unmount());
  expect(cancel).toHaveBeenCalledTimes(1);
});
