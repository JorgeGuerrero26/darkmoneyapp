import { SmartSuggestion as FamilySuggestion, type SmartSuggestionProps } from "@jorgeguerrero26/darkcompany-ui-native/feedback";
import { useHaptics } from "../../hooks/useHaptics";
export { SmartSuggestionPending } from "@jorgeguerrero26/darkcompany-ui-native/feedback";

export function SmartSuggestion({ onApply, ...props }: SmartSuggestionProps) {
  const haptics = useHaptics();
  return <FamilySuggestion {...props} onApply={() => { haptics.light(); onApply(); }} />;
}
