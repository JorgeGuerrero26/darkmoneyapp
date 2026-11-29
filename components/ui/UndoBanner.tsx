import { UndoNotice, type UndoNoticeProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/UndoNotice";
import { useToast } from "../../hooks/useToast";
import { TOAST_DURATION_MS } from "../../constants/config";

export function UndoBanner(props: Omit<UndoNoticeProps, "show">) {
  const { showRichToast } = useToast();
  return <UndoNotice {...props} durationMs={props.durationMs ?? TOAST_DURATION_MS} show={showRichToast} />;
}
