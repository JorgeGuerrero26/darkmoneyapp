import { FormDateRow as FamilyFormDateRow, type FormDateRowProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/FormDateRow";
import { todayPeru } from "../../lib/date";
import { DatePickerModal } from "./DatePickerModal";

type Props = Omit<FormDateRowProps, "today" | "Picker">;
export function FormDateRow(props: Props) {
  return <FamilyFormDateRow {...props} today={todayPeru()} Picker={DatePickerModal} />;
}
