import { ActivityNotice } from "@jorgeguerrero26/darkcompany-ui-native/controls/ActivityNotice";
import { useUiStore } from "../../store/ui-store";

export function ActivityNoticeContainer() {
  const notice = useUiStore((state) => state.activityNotice);
  const suppressed = useUiStore((state) => state.toasts.length > 0);
  return <ActivityNotice notice={notice} suppressed={suppressed} />;
}
