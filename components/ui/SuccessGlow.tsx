import { SuccessGlow as FamilySuccessGlow } from "@jorgeguerrero26/darkcompany-ui-native/controls/SuccessGlow";
import { COLORS } from "../../constants/theme";
import { useUiStore } from "../../store/ui-store";

export function SuccessGlow() {
  const token = useUiStore((state) => state.successGlowToken);
  return <FamilySuccessGlow event={token || null} color={COLORS.success} />;
}
