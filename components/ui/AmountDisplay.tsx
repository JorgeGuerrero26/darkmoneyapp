import type { StyleProp, TextStyle } from "react-native";
import { NumericText } from "@jorgeguerrero26/darkcompany-ui-native/controls/NumericText";
import { COLORS } from "../../constants/theme";
import type { MovementType } from "../../types/domain";
import {
  movementDisplayAmount,
  movementDisplayColor,
  movementDisplayPrefix,
} from "../../lib/movement-display";

type Props = {
  amount: number;
  currencyCode: string;
  movementType?: MovementType;
  sourceAmount?: number | null;
  destinationAmount?: number | null;
  size?: "sm" | "md" | "lg" | "xl" | "display";
  style?: StyleProp<TextStyle>;
  /** Sobrescribe el color derivado del tipo. Para quien ya lo calculo con mas contexto. */
  color?: string;
  /** Idem con el signo. "" fuerza sin signo; undefined deja el derivado del tipo. */
  prefix?: string;
  /**
   * La cifra entera a un solo tamaño, con el símbolo y el signo en gris a un cuerpo menor.
   *
   * Para la cifra protagonista de una pantalla de detalle, donde no compite con nada. La
   * jerarquía de tres escalas —símbolo al 43 %, céntimos al 48 %— está pensada para una columna
   * de cifras que se comparan de un vistazo; sola y en grande hace que "S/ 1.50" se lea como
   * "S/ 1", que es el recurso de los precios de tienda.
   */
  flat?: boolean;
};

import {
  formatCurrency as formatCurrencyPure,
  formatCurrencyParts,
  maskedCurrencyLabel,
} from "../../lib/format-currency";
import { useUiStore } from "../../store/ui-store";

/**
 * Versión con modo privacidad del formateador puro: los 81 consumidores de UI
 * importan desde aquí. Lectura imperativa del store — el re-render lo fuerzan
 * las suscripciones de pantalla/fila (ver useUiStore((s) => s.privacyMode)).
 */
export function formatCurrency(amount: number, currencyCode: string): string {
  if (useUiStore.getState().privacyMode) return maskedCurrencyLabel(currencyCode);
  return formatCurrencyPure(amount, currencyCode);
}

/**
 * La cifra SIN el símbolo de moneda: "6,800.00".
 *
 * Para la cinta de resumen, donde la moneda ya la lleva la etiqueta ("NETO PEN"). Repetir el
 * símbolo en cada columna no añade nada y sí quita ancho: con tres columnas en 393px, un
 * "S/ 3,143.50" a 20px no entra, y la cifra —que es lo único que importa ahí— acaba
 * encogiéndose hasta desaparecer.
 *
 * Respeta el modo privacidad igual que `formatCurrency`.
 */
export function formatAmountPlain(amount: number, currencyCode: string, signed = false): string {
  if (useUiStore.getState().privacyMode) return "••••";
  const { integer, fraction } = formatCurrencyParts(amount, currencyCode);
  const sign = signed ? (amount < 0 ? "−" : "+") : amount < 0 ? "−" : "";
  return `${sign}${integer}${fraction}`;
}

export function AmountDisplay({
  amount,
  currencyCode,
  movementType,
  sourceAmount,
  destinationAmount,
  size = "md",
  style,
  color: colorOverride,
  prefix: prefixOverride,
  flat = false,
}: Props) {
  let color = COLORS.text;
  let prefix = "";
  let displayAmount = Math.abs(amount);

  if (movementType === "obligation_payment") {
    color = movementDisplayColor({
      movementType,
      sourceAmount,
      destinationAmount,
    });
    prefix = movementDisplayPrefix({
      movementType,
      sourceAmount,
      destinationAmount,
    });
    displayAmount = movementDisplayAmount({
      movementType,
      sourceAmount,
      destinationAmount,
    });
  } else if (movementType === "income" || movementType === "refund") {
    color = COLORS.income;
    prefix = "+";
  } else if (movementType === "expense" || movementType === "subscription_payment") {
    color = COLORS.expense;
    prefix = "-";
  } else if (movementType === "transfer") {
    color = COLORS.transfer;
  }

  if (colorOverride) color = colorOverride;
  if (prefixOverride !== undefined) prefix = prefixOverride;

  const value = useUiStore.getState().privacyMode
    ? maskedCurrencyLabel(currencyCode)
    : formatCurrencyParts(displayAmount, currencyCode);

  return <NumericText value={value} prefix={prefix} size={size} style={style} color={color} flat={flat} />;
}
