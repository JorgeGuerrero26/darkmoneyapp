import { DatePickerInput as FamilyDatePickerInput, type DatePickerInputProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/DatePickerInput";
import { todayPeru } from "../../lib/date";
import { DatePickerModal } from "./DatePickerModal";

type Props = Omit<DatePickerInputProps, "today" | "Picker">;
export function DatePickerInput(props: Props) {
  return <FamilyDatePickerInput {...props} today={todayPeru()} Picker={DatePickerModal} />;
}
