import { StyleSheet } from "react-native";
import { SelectSheet, type SelectSheetProps, type SelectOption as FamilySelectOption } from "@jorgeguerrero26/darkcompany-ui-native";
import { BottomSheet } from "./BottomSheet";
import { SafeBlurView } from "./SafeBlurView";
import { TextField } from "./TextField";

export type SelectOption<T = number | null> = FamilySelectOption<T>;

/** Product adapter: forms retain their native Modal host and field feedback. */
export function SearchableSelectSheet<T = number | null>(props: SelectSheetProps<T>) {
  return <SelectSheet {...props}
    renderBackdrop={() => <SafeBlurView intensity={45} tint="dark" style={StyleSheet.absoluteFillObject} />}
    renderSearchInput={(input) => <TextField {...input} containerStyle={{ alignSelf: "stretch" }} />}
    renderStandalone={props.renderStandalone ?? (({ children, entranceAnimation, ...presentation }) => (
      <BottomSheet {...presentation} snapHeight={0.6} scrollEnabled={false} entranceAnimation={entranceAnimation === "springFade" ? "springFade" : "slide"}>
        {children}
      </BottomSheet>
    ))}
  />;
}
