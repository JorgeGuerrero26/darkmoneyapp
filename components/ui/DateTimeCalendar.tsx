import { DateTimeCalendar as FamilyCalendar, type DateTimeCalendarProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/DateTimeCalendar";
import { todayPeru } from "../../lib/date";

export function DateTimeCalendar(props: Omit<DateTimeCalendarProps, "today">) {
  return <FamilyCalendar {...props} today={todayPeru()} />;
}
