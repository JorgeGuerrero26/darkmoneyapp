import { OfflineNotice as FamilyNotice, type OfflineNoticeProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/OfflineNotice";
import { useIsOnline } from "../../hooks/useIsOnline";

export function OfflineNotice(props: Omit<OfflineNoticeProps, "online">) {
  const online = useIsOnline();
  return <FamilyNotice {...props} online={online} />;
}
