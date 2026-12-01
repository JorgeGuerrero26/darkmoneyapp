import { Modal } from "react-native";
import { ContextSelector, type ContextOption, type ContextSelectorHostProps } from "@jorgeguerrero26/darkcompany-ui-native/navigation";
import { useWorkspace, useWorkspaceListStore } from "../../lib/workspace-context";
import type { Workspace } from "../../types/domain";

const renderHost = ({ visible, onClose, children }: ContextSelectorHostProps) =>
  <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>{children}</Modal>;
const option = (workspace: Workspace): ContextOption<number> => ({
  id: workspace.id, name: workspace.name,
  detail: `${workspace.kind === "personal" ? "Personal" : "Compartido"} · ${workspace.role}`,
});
export function WorkspaceSelector({ entranceAnimation = "fade" }: { entranceAnimation?: "fade" | "springFade" }) {
  const { activeWorkspace, setActiveWorkspaceId } = useWorkspace();
  const { workspaces } = useWorkspaceListStore();
  return <ContextSelector activeOption={activeWorkspace ? option(activeWorkspace) : null} options={workspaces.map(option)}
    onSelect={setActiveWorkspaceId} title="Cambiar workspace" renderHost={renderHost} entranceAnimation={entranceAnimation} />;
}
