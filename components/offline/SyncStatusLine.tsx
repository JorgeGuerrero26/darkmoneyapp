import { SyncStatusLine as FamilyStatus } from "@jorgeguerrero26/darkcompany-ui-native/controls/SyncStatusLine";
import { setPendingSheetOpen } from "../../lib/offline/pending-sheet";
import type { SyncLine } from "../../lib/offline/status-copy";

export function SyncStatusLine({ line }: { line: SyncLine }) {
  return <FamilyStatus line={line} onPress={() => setPendingSheetOpen(true)} />;
}
