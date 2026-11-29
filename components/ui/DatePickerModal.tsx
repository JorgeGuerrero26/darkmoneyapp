import { Modal } from "react-native";
import { DatePickerSheet, type DatePickerSheetProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/DatePickerSheet";
import { todayPeru } from "../../lib/date";

export function DatePickerModal(props: Omit<DatePickerSheetProps, "today">) {
  return <Modal visible={props.visible} transparent animationType="fade" onRequestClose={props.onClose}>
    <DatePickerSheet {...props} today={todayPeru()} />
  </Modal>;
}
