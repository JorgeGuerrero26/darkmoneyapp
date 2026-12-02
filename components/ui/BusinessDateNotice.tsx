import { AdvisoryNotice } from "@jorgeguerrero26/darkcompany-ui-native/controls/AdvisoryNotice";
import { useHolidayNotice } from "../../hooks/useHolidayNotice";

type Props = {
  dateValue: string;
  countryCode?: string;
  onApplySuggestedDate?: (value: string) => void;
};

export function BusinessDateNotice({ dateValue, countryCode = "PE", onApplySuggestedDate }: Props) {
  const { notice } = useHolidayNotice(dateValue, countryCode);
  if (!notice) return null;

  return (
    <AdvisoryNotice
      title={notice.title}
      detail={notice.detail}
      action={onApplySuggestedDate ? {
        label: "Usar fecha sugerida",
        onPress: () => onApplySuggestedDate(notice.suggestedDate),
      } : undefined}
    />
  );
}
