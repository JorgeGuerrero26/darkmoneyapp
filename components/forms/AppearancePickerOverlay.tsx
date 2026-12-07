import type { ComponentType } from "react";
import { AppearanceOverlay } from "@jorgeguerrero26/darkcompany-ui-native/controls/AppearanceOverlay";

import { COLORS } from "../../constants/theme";

/**
 * Seis tonos, todos del sistema.
 *
 * Los doce anteriores —violeta, rosa, azul eléctrico, naranja saturado— no aparecían en ninguna
 * otra pantalla. Son **etiquetas para reconocer de un vistazo**, no decoración libre, así que
 * salen de la paleta que ya usa la app.
 *
 * El violeta queda fuera a propósito aunque exista (`COLORS.pro`): está reservado a la IA, y
 * usarlo para una categoría cualquiera lo vacía de significado.
 */
export const CATEGORY_COLOR_CHOICES = [
  COLORS.pine,
  COLORS.dangerSoft,
  COLORS.ember,
  COLORS.gold,
  COLORS.dangerStrong,
  COLORS.neutral,
];

type IconOption = { key: string; Icon: ComponentType<{ size?: number; color?: string; strokeWidth?: number }> };

type Props = {
  visible: boolean;
  onClose: () => void;
  title?: string;
  color: string;
  onColorChange: (color: string) => void;
  icon: string;
  onIconChange: (icon: string) => void;
  iconOptions: IconOption[];
  /** Compara la clave elegida con la de cada opción; los iconos tienen alias. */
  isIconSelected?: (optionKey: string, current: string) => boolean;
};

/**
 * La cuadrícula de íconos y colores, ahora **detrás de una fila**.
 *
 * Nueva categoría abría con 29 íconos y 10 colores: 400 px de decoración antes del campo NOMBRE,
 * que es el único obligatorio. Elegir sigue siendo posible; solo deja de ser lo primero.
 *
 * Va por la prop `overlay` del sheet del formulario: iOS presenta un Modal a la vez, así que un
 * selector hermano no llegaría a aparecer.
 */
export function AppearancePickerOverlay({
  title = "Apariencia",
  icon,
  iconOptions,
  isIconSelected = (key, current) => key === current,
  ...props
}: Props) {
  return (
    <AppearanceOverlay
      {...props}
      title={title}
      colorLabel="Color"
      iconLabel="Ícono"
      closeLabel="Cerrar"
      colors={CATEGORY_COLOR_CHOICES}
      icons={iconOptions.map((option) => ({
        ...option,
        label: `Ícono ${option.key}`,
        selected: isIconSelected(option.key, icon),
      }))}
    />
  );
}
