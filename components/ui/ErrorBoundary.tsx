import type { ErrorInfo } from "react";
import { ErrorBoundary as FamilyBoundary, type ErrorBoundaryProps } from "@jorgeguerrero26/darkcompany-ui-native/feedback";
import { logError } from "../../lib/error-logger";

function reportError(error: unknown, info: ErrorInfo) {
  logError("error_boundary", error instanceof Error ? error.message : String(error), {
    stack: error instanceof Error ? error.stack : undefined,
    componentStack: info.componentStack ?? undefined,
  });
}
export function ErrorBoundary(props: Omit<ErrorBoundaryProps, "onError">) {
  return <FamilyBoundary {...props} onError={reportError} />;
}
