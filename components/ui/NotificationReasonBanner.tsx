import { DismissibleNotice } from "@jorgeguerrero26/darkcompany-ui-native/feedback";
export function NotificationReasonBanner({ reason, onDismiss }: { reason: string | null; onDismiss: () => void }) {
  return <DismissibleNotice message={reason} onDismiss={onDismiss} />;
}
