import { FeatureBadge } from "@jorgeguerrero26/darkcompany-ui-native/overlays";

import { useAuth } from "../../lib/auth-context";
import { useUserEntitlementQuery } from "../../services/queries/workspace-data";
import { COLORS, SURFACE } from "../../constants/theme";

type Props = {
  compact?: boolean;
};

export function PlanStatusBadge({ compact = false }: Props) {
  const { user, profile } = useAuth();
  const entitlementQuery = useUserEntitlementQuery(
    user?.id ?? profile?.id ?? null,
    profile?.email ?? user?.email ?? null,
  );

  if (!user?.id && !profile?.id) return null;

  // Mientras se comprueba no se pinta nada. "Comprobando plan" era lo primero que leía el
  // usuario debajo de su nombre al abrir la app: anunciar que el sistema está preguntando no
  // es información, y el que abre su app de finanzas no viene a saber eso.
  if (entitlementQuery.isLoading && !entitlementQuery.data) return null;

  const isPro = entitlementQuery.data?.proAccessEnabled ?? false;
  const label = isPro
    ? compact ? "Pro" : "Usuario Pro"
    : compact ? "Free" : "Usuario Free";

  return (
    <FeatureBadge
      variant="status"
      label={label}
      color={isPro ? COLORS.pro : COLORS.fog}
      backgroundColor={isPro ? COLORS.pro + "18" : SURFACE.subtle}
      borderColor={isPro ? COLORS.pro + "44" : SURFACE.cardBorder}
    />
  );
}
