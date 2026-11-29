import { ScreenHeader as FamilyHeader, type ScreenHeaderProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/ScreenHeader";
import { PlanStatusBadge } from "../ui/PlanStatusBadge";
import { useHaptics } from "../../hooks/useHaptics";
import { useSyncLine } from "../../hooks/useSyncLine";
import { SyncStatusLine } from "../offline/SyncStatusLine";

type Props = Omit<ScreenHeaderProps, "metadata" | "badge"> & { showPlanBadge?: boolean; compactPlanBadge?: boolean; hideSyncStatus?: boolean };
export function ScreenHeader({ showPlanBadge = false, compactPlanBadge = false, hideSyncStatus = false, onBack, ...props }: Props) {
  const haptics = useHaptics();
  const syncLine = useSyncLine();
  return <FamilyHeader {...props} onBack={onBack ? () => { haptics.light(); onBack(); } : undefined}
    metadata={!hideSyncStatus && syncLine ? <SyncStatusLine line={syncLine} /> : undefined}
    badge={showPlanBadge ? <PlanStatusBadge compact={compactPlanBadge} /> : undefined} />;
}
