import { AdvisoryNotice } from "@jorgeguerrero26/darkcompany-ui-native/controls/AdvisoryNotice";
import type { AiFeatureUsageToday } from "../../services/queries/notification-detection";

type Props = {
  usage: AiFeatureUsageToday[] | undefined;
  threshold?: number;
};

const FEATURE_LABEL: Record<string, string> = {
  "movement-category-ai-suggestion": "categorias",
  "movement-counterparty-ai-suggestion": "contrapartes",
  "movement-description-ai-cleanup": "limpieza de descripcion",
  "movement-risk-ai-explanation": "riesgo",
};

export function AiQuotaWarningBanner({ usage, threshold = 0.85 }: Props) {
  if (!usage?.length) return null;
  const saturated = usage.filter((row) => row.ratio >= threshold);
  if (saturated.length === 0) return null;

  const message = saturated
    .map((row) => {
      const label = FEATURE_LABEL[row.featureKey] ?? row.featureKey;
      return `${label} ${row.used}/${row.limit}`;
    })
    .join(" · ");

  return <AdvisoryNotice variant="banner" title="Te quedan pocas sugerencias IA hoy" detail={message} />;
}
