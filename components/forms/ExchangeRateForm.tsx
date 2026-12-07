import { FormFeedbackProvider, FormSubmitBar } from "../../components/ui/FormFeedback";
import { requiredField, optionalNumberField, parseFormAmountInput } from "../../lib/form-field-rules";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { ArrowRight } from "lucide-react-native";

import { InlineSelectField } from "@jorgeguerrero26/darkcompany-ui-native/controls/InlineSelectField";
import { COLORS, FONT_FAMILY, FONT_SIZE, RADIUS, SPACING, SURFACE } from "../../constants/theme";
import { TextField } from "../ui/TextField";

type CurrencyPickerProps = {
  label: string;
  fieldId: string;
  value: string;
  onChange: (value: string) => void;
  options: string[];
  exclude?: string;
};

function CurrencyPicker({ fieldId, label, value, onChange, options, exclude }: CurrencyPickerProps) {
  const available = options.filter((option) => option !== exclude);
  const [custom, setCustom] = useState(() => (available.includes(value) ? "" : value));
  return (
    <InlineSelectField
      fieldId={fieldId}
      label={label}
      value={value}
      displayValue={value}
      options={available.map((code) => ({ value: code, label: code }))}
      onChange={(code) => {
        onChange(code);
        setCustom("");
      }}
      footer={(
        <TextField
          style={styles.input}
          placeholder="Otra (ej. JPY)"
          placeholderTextColor={COLORS.storm}
          value={custom}
          onChangeText={(next) => {
            const upper = next.toUpperCase();
            setCustom(upper);
            onChange(upper);
          }}
          autoCapitalize="characters"
          maxLength={3}
        />
      )}
    />
  );
}
type Props = {
  visible?: boolean;
  initialFrom?: string;
  initialTo?: string;
  initialRate?: string;
  initialNotes?: string;
  currencyOptions: string[];
  onSave: (from: string, to: string, rate: number, notes: string) => void;
  onCancel: () => void;
  loading: boolean;
};

export function ExchangeRateForm({
  initialFrom = "",
  initialTo = "",
  initialRate = "",
  initialNotes = "",
  currencyOptions,
  visible = true,
  onSave,
  onCancel: _onCancel,
  loading,
}: Props) {
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState(initialTo);
  const [rate, setRate] = useState(initialRate);
  const [notes, setNotes] = useState(initialNotes);
  const [, setError] = useState<string | null>(null);

  function handleSave() {
    const fromTrim = from.trim().toUpperCase();
    const toTrim = to.trim().toUpperCase();
    const rateNum = parseFormAmountInput(rate, "rate") ?? Number.NaN;
    if (!fromTrim || fromTrim.length !== 3) {
      setError("Moneda origen inválida (ej. USD)");
      return;
    }
    if (!toTrim || toTrim.length !== 3) {
      setError("Moneda destino inválida (ej. PEN)");
      return;
    }
    if (Number.isNaN(rateNum) || rateNum <= 0) {
      setError("Tasa debe ser un número positivo");
      return;
    }
    if (fromTrim === toTrim) {
      setError("Las monedas no pueden ser iguales");
      return;
    }
    setError(null);
    return onSave(fromTrim, toTrim, rateNum, notes.trim());
  }

  const validationFields = { from: requiredField(from, "Elige la moneda origen", from.trim().length !== 3 ? "Elige una moneda válida" : null), to: requiredField(to, "Elige la moneda destino", to === from ? "Las monedas deben ser diferentes" : to.trim().length !== 3 ? "Elige una moneda válida" : null), rate: { ...optionalNumberField(rate, { positive: true, kind: "rate" }), missing: !rate.trim() ? "Ingresa el tipo de cambio" : null }, notes: { value: notes } };

  return (
    <FormFeedbackProvider visible={visible} busy={loading} fields={validationFields} onSubmit={handleSave}>

    <View style={styles.body}>
      {/* Antes decía literalmente «1 [origen] = tasa [destino]»: una plantilla que nadie
          rellenó. Ahora se lee con las monedas elegidas, y mientras falten lo explica. */}
      <Text style={styles.hint}>
        {from && to
          ? `La tasa dice cuántos ${to} equivale 1 ${from}.`
          : "La tasa dice cuántas unidades de la moneda destino equivalen a 1 de la de origen."}
      </Text>

      <View style={styles.pairRow}>
        <View style={styles.pairInputWrap}>
          <CurrencyPicker fieldId="from" label="Moneda origen" value={from} onChange={setFrom} options={currencyOptions} exclude={to} />
        </View>
        <View style={styles.arrowWrap}>
          <ArrowRight size={18} color={COLORS.storm} />
        </View>
        <View style={styles.pairInputWrap}>
          <CurrencyPicker fieldId="to" label="Moneda destino" value={to} onChange={setTo} options={currencyOptions} exclude={from} />
        </View>
      </View>

      <Text style={styles.inputLabel}>Tasa de cambio</Text>
      <TextField
        style={styles.input}
        placeholder="3.72"
        placeholderTextColor={COLORS.storm}
        fieldId="rate"
        value={rate}
        onChangeText={setRate}
        keyboardType="decimal-pad"
      />

      <Text style={styles.inputLabel}>Notas (opcional)</Text>
      <TextField fieldId="notes"
        style={styles.input}
        placeholder="ej. Tipo de cambio BCP"
        placeholderTextColor={COLORS.storm}
        value={notes}
        onChangeText={setNotes}
      />


      <FormSubmitBar onSubmit={handleSave} loading={loading} />
    </View>
    </FormFeedbackProvider>
  );
}

const styles = StyleSheet.create({
  body: { gap: SPACING.md, paddingBottom: SPACING.lg },
  hint: { fontFamily: FONT_FAMILY.body, fontSize: FONT_SIZE.sm, color: COLORS.storm },
  pairRow: { flexDirection: "row", alignItems: "flex-start", gap: SPACING.sm },
  pairInputWrap: { flex: 1 },
  arrowWrap: { paddingTop: SPACING.xxl + SPACING.xs / 2 },
  inputLabel: {
    fontFamily: FONT_FAMILY.bodySemibold,
    fontSize: FONT_SIZE.xs,
    color: COLORS.storm,
    marginBottom: SPACING.xs,
  },
  input: {
    backgroundColor: SURFACE.input,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: SURFACE.inputBorder,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    fontFamily: FONT_FAMILY.body,
    fontSize: FONT_SIZE.md,
    color: COLORS.ink,
  },
  errorBanner: {
    backgroundColor: SURFACE.dangerBg,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    borderColor: SURFACE.dangerBorder,
    padding: SPACING.sm,
  },
  errorText: {
    fontFamily: FONT_FAMILY.bodyMedium,
    fontSize: FONT_SIZE.xs,
    color: COLORS.rosewood,
  },
  actions: { flexDirection: "row", gap: SPACING.sm, marginTop: SPACING.xs },
  cancelBtn: {
    flex: 1,
    paddingVertical: SPACING.sm + 2,
    borderRadius: RADIUS.md,
    backgroundColor: SURFACE.card,
    borderWidth: 1,
    borderColor: SURFACE.cardBorder,
    alignItems: "center",
  },
  cancelText: {
    fontFamily: FONT_FAMILY.bodySemibold,
    fontSize: FONT_SIZE.sm,
    color: COLORS.storm,
  },
  saveBtn: {
    flex: 1,
    paddingVertical: SPACING.sm + 2,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.pine,
    alignItems: "center",
  },
  saveText: {
    fontFamily: FONT_FAMILY.bodySemibold,
    fontSize: FONT_SIZE.sm,
    color: COLORS.textInverse,
  },
  disabled: { opacity: 0.6 },
});
