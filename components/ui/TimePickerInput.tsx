import { Modal } from "react-native";
import { TimePickerInput as FamilyInput, type TimePickerInputProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/TimePickerInput";

const renderHost: TimePickerInputProps["renderHost"] = ({ visible, onClose, children }) =>
  <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>{children}</Modal>;

export function TimePickerInput(props: Omit<TimePickerInputProps, "renderHost">) {
  return <FamilyInput {...props} renderHost={renderHost} />;
}
