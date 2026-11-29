import type { ReactNode } from "react";
import { Toast, ToastProvider as FamilyToastProvider, useToast, type ToastConfig } from "@jorgeguerrero26/darkcompany-ui-native/controls/Toast";
import { useUiStore } from "../store/ui-store";
import { TOAST_DURATION_MS } from "../constants/config";

export type { ToastConfig, ToastType } from "@jorgeguerrero26/darkcompany-ui-native/controls/Toast";
export const useDarkMoneyToast = useToast;
export function DarkMoneyToast(props: { config: ToastConfig | null; onHide: () => void }) {
  const topOffset = useUiStore((state) => state.networkBannerHeight);
  return <Toast {...props} topOffset={topOffset} defaultDurationMs={TOAST_DURATION_MS} />;
}
export function ToastProvider({ children }: { children: ReactNode }) {
  const topOffset = useUiStore((state) => state.networkBannerHeight);
  return <FamilyToastProvider topOffset={topOffset} defaultDurationMs={TOAST_DURATION_MS}>{children}</FamilyToastProvider>;
}
