import { DateTimeSheet as FamilySheet, type DateTimeSheetProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/DateTimeSheet";
import { todayPeru } from "../../lib/date";

export function DateTimeSheet(props: Omit<DateTimeSheetProps, "today">) {
  return <FamilySheet {...props} today={todayPeru()} />;
}
