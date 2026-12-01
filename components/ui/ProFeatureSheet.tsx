import { ArrowUpRight, X } from "lucide-react-native";
import { FeatureBadge, FeatureNoticeActions, FeatureNoticeContent, FeatureNoticeSheet } from "@jorgeguerrero26/darkcompany-ui-native/overlays";
import { COLORS } from "../../constants/theme";

type Props = { visible: boolean; title: string; description: string; onClose: () => void; onViewPro: () => void };
export function ProBadge() { return <FeatureBadge label="PRO" color={COLORS.pro} backgroundColor={COLORS.proMuted} />; }
function actions({ onClose, onViewPro }: Pick<Props, "onClose" | "onViewPro">) {
  return {
    secondary: { label: "Ahora no", accessibilityLabel: "Cerrar aviso PRO", icon: X, onPress: onClose },
    primary: { label: "Ver PRO", accessibilityLabel: "Ver planes DarkMoney PRO", icon: ArrowUpRight, onPress: onViewPro },
  };
}
export function ProFeatureSheet(props: Props) {
  return <FeatureNoticeSheet {...props} {...actions(props)} sheetTitle="Disponible con PRO" badge={<ProBadge />} />;
}
export function ProFeatureContent(props: Pick<Props, "title" | "description">) {
  return <FeatureNoticeContent {...props} badge={<ProBadge />} />;
}
export function ProFeatureActions(props: Pick<Props, "onClose" | "onViewPro">) {
  return <FeatureNoticeActions {...actions(props)} />;
}
