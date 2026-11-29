import { FormFeedbackProvider as FamilyProvider, type FormFeedbackProviderProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/FormFeedback";
import { humanizeError } from "../../lib/errors";
import { formErrorFields } from "../../lib/form-errors";
export * from "@jorgeguerrero26/darkcompany-ui-native/controls/FormFeedback";
export function FormFeedbackProvider(props: Omit<FormFeedbackProviderProps, "describeError" | "mapError">) {
  return <FamilyProvider {...props} describeError={humanizeError} mapError={formErrorFields} />;
}
