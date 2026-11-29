import { parseAmountInput, type ParseAmountKind } from "./amount-parsing";
import { requiredField, type FormFieldRule } from "@jorgeguerrero26/darkcompany-core";
export { requiredField, integerField, emailField, passwordField, dateField } from "@jorgeguerrero26/darkcompany-core";

export function positiveAmountField(value: string, message = "Ingresa el monto", invalid?: string | null, open?: () => void): FormFieldRule {
  const number = parseFormAmountInput(value);
  return requiredField(value, message, number == null || number <= 0 ? "El monto debe ser mayor a cero" : invalid, open);
}

export function selectedAccountField(value: number | null, accounts: readonly { id: number; isArchived?: boolean }[], optional = false): FormFieldRule {
  const rule = requiredField(value, accounts.length ? "Elige una cuenta" : "Crea una cuenta para continuar", value != null && !accounts.some((account) => account.id === value && !account.isArchived) ? "Esta cuenta ya no está disponible" : null);
  return { ...rule, missing: optional ? null : rule.missing, serverKeys: ["settlement_account_id"] };
}

/** Form input is numeric; unlike receipt extraction, letters must not silently disappear. */
export function parseFormAmountInput(value: string | null | undefined, kind: ParseAmountKind = "amount"): number | null {
  if (value == null || !/^-?[\d.,\s]+$/.test(value.trim())) return null;
  return parseAmountInput(value, { kind });
}

export function optionalNumberField(value: string, options: { positive?: boolean; nonnegative?: boolean; kind?: ParseAmountKind } = {}): FormFieldRule {
  const number = parseFormAmountInput(value, options.kind);
  return { value, invalid: !value.trim() ? null : number == null ? "Escribe un número válido"
    : options.positive && number <= 0 ? "El monto debe ser mayor a cero"
      : options.nonnegative && number < 0 ? "El valor no puede ser negativo" : null };
}
