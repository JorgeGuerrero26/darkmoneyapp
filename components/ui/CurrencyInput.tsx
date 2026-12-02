import { forwardRef } from "react";
import type { TextInput } from "react-native";
import { NumericInput, type NumericInputProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/NumericInput";
import { formatCurrencyParts } from "../../lib/format-currency";

type Props = Omit<NumericInputProps, "symbol" | "accessibilityLabel" | "accessibilityHint"> & {
  currencyCode: string;
};

export const CurrencyInput = forwardRef<TextInput, Props>(function CurrencyInput({
  currencyCode,
  value,
  onChangeText,
  label,
  error,
  placeholder = "0.00",
  onBlur,
  ...props
}, ref) {
  function handleChange(text: string) {
    // Allow digits and a single decimal point
    const cleaned = text.replace(/[^0-9.]/g, "");
    const parts = cleaned.split(".");
    if (parts.length > 2) return; // reject second dot
    if (parts[0] && parts[0].length > 12) return; // max 12 integer digits
    if (parts[1] && parts[1].length > 2) return; // max 2 decimal places
    onChangeText(cleaned);
  }

  // Formatting through the same path as AmountDisplay preserves the Hermes symbol.
  const currencySymbol = formatCurrencyParts(0, currencyCode).symbol || currencyCode;

  // Al salir del campo se completan los decimales: 21.3 escrito queda como 21.30.
  function normalizeAmount() {
    const trimmed = value.trim();
    if (!trimmed) return;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return;
    const normalized = parsed.toFixed(2);
    if (normalized !== trimmed) onChangeText(normalized);
  }

  return (
    <NumericInput
      {...props}
      ref={ref}
      symbol={currencySymbol}
      value={value}
      label={label}
      error={error}
      placeholder={placeholder}
      onChangeText={handleChange}
      onBlur={() => {
        normalizeAmount();
        onBlur?.();
      }}
      accessibilityLabel={label ? `${label} en ${currencyCode}` : `Monto en ${currencyCode}`}
      accessibilityHint={error ? `Error: ${error}` : undefined}
    />
  );
});
