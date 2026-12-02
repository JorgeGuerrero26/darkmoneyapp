import { createRef } from "react";
import { Animated, StyleSheet, Text, TextInput, TouchableOpacity } from "react-native";
import { NumericText } from "@jorgeguerrero26/darkcompany-ui-native/controls/NumericText";
import { SuccessGlow } from "@jorgeguerrero26/darkcompany-ui-native/controls/SuccessGlow";
import { CurrencyInput } from "../components/ui/CurrencyInput";
import { FONT_SIZE } from "../constants/theme";

const { act, create } = require("react-test-renderer");
let tree: ReturnType<typeof create> | undefined;

afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  jest.restoreAllMocks();
});

it("shows grouped digits while blurred and sends only raw valid edits to the form", () => {
  const onChange = jest.fn();
  const onFocus = jest.fn();
  const onBlur = jest.fn();
  const ref = createRef<TextInput>();

  act(() => {
    tree = create(
      <CurrencyInput
        ref={ref}
        value="2630.5"
        currencyCode="PEN"
        label="Importe"
        error="Revisa el importe"
        size="compact"
        onChangeText={onChange}
        onFocus={onFocus}
        onBlur={onBlur}
      />,
    );
  });
  const input = () => tree!.root.findByType(TextInput);
  expect(input().props).toMatchObject({ value: "2,630.5", keyboardType: "decimal-pad",
    accessibilityLabel: "Importe en PEN", accessibilityHint: "Error: Revisa el importe" });
  expect(StyleSheet.flatten(input().props.style).fontSize).toBe(FONT_SIZE.xl);
  const alert = tree!.root.findByType(TouchableOpacity)
    .findAllByType(Text).find((node: { props: { accessibilityRole?: string } }) => node.props.accessibilityRole === "alert");
  expect(alert?.props.children).toBe("Revisa el importe");

  expect(ref.current).not.toBeNull();
  const focus = jest.spyOn(ref.current!, "focus").mockImplementation(() => {});
  act(() => ref.current!.focus());
  act(() => tree!.root.findByType(TouchableOpacity).props.onPress());
  expect(focus).toHaveBeenCalledTimes(2);
  act(() => input().props.onFocus());
  expect(onFocus).toHaveBeenCalledTimes(1);
  expect(input().props.value).toBe("2630.5");
  act(() => {
    input().props.onChangeText("26a30.5");
    input().props.onChangeText("2630.555");
    input().props.onChangeText("26.30.5");
    input().props.onChangeText("1234567890123");
  });
  expect(onChange.mock.calls).toEqual([["2630.5"]]);
  act(() => input().props.onBlur());
  expect(onChange.mock.calls).toEqual([["2630.5"], ["2630.50"]]);
  expect(onBlur).toHaveBeenCalledTimes(1);
  expect(input().props.value).toBe("2,630.5");
});

it("retains the mobile scale for quiet units, condensed fractions and flat text", () => {
  const value = { symbol: "cm", integer: "1,234", fraction: ".50" };
  const children = () => tree!.root.findAllByType(Text).slice(1);
  act(() => { tree = create(<NumericText value={value} prefix="+" size="display" color="#F4F1EC" />); });
  expect(children().map((node: { props: { children: unknown } }) => node.props.children))
    .toEqual(["+", ["cm", " "], "1,234", ".50"]);
  expect(StyleSheet.flatten(children()[1].props.style).fontSize).toBe(19);
  expect(StyleSheet.flatten(children()[3].props.style)).toMatchObject({ fontSize: 21, color: "#F4F1EC8C" });
  act(() => tree!.update(<NumericText value={value} prefix="+" size="display" flat />));
  expect(children()[2].props.children).toEqual(["1,234", ".50"]);
  expect(StyleSheet.flatten(children()[0].props.style).fontSize).toBe(22);
  act(() => tree!.update(<NumericText value="cm ••••" />));
  expect(tree!.root.findByType(Text).props.children).toBe("cm ••••");
});

it("animates once per event, interrupts on the next event and ignores touch", () => {
  const animation = { start: jest.fn(), stop: jest.fn(), reset: jest.fn() };
  jest.spyOn(Animated, "sequence").mockReturnValue(animation);
  const update = (event: number | null, color = "green") => (
    <SuccessGlow event={event} color={color} />
  );
  act(() => { tree = create(update(null)); });
  expect(animation.start).not.toHaveBeenCalled();
  act(() => tree!.update(update(1)));
  act(() => tree!.update(update(1, "blue")));
  expect(animation.start).toHaveBeenCalledTimes(1);
  expect(tree!.root.findByType(Animated.View).props.pointerEvents).toBe("none");
  act(() => tree!.update(update(2)));
  expect(animation.start).toHaveBeenCalledTimes(2);
  expect(animation.stop).toHaveBeenCalledTimes(1);
});
