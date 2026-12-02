import { useCallback } from "react";
import { FormHelp, type FormHelpProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/FormHelp";
import { useFirstRunHelp } from "@jorgeguerrero26/darkcompany-ui-native/hooks";
import AsyncStorage from "@react-native-async-storage/async-storage";

/**
 * La explicación aparece **una vez** y después vive detrás del "?".
 *
 * Nueva suscripción traía ~900 px de prosa: un párrafo de intro a las fechas, otro dentro de
 * cada una de las tres tarjetas de fecha, y una tarjeta "Así lo hará el sistema" que redactaba
 * en cuatro frases lo que ya habías elegido arriba.
 *
 * Alguien los escribió porque el modelo de fechas confunde de verdad, así que borrarlos deja al
 * usuario adivinando; dejarlos fijos hace el formulario impasable. La primera vez que abres el
 * formulario se muestran; a partir de ahí se buscan a propósito.
 *
 * La frase que desambigua el campo obligatorio NO va aquí: esa se queda fija bajo su campo.
 */
export function useFormFirstRunHelp(storageKey: string, visible: boolean) {
  const readSeen = useCallback(async () => Boolean(await AsyncStorage.getItem(storageKey)), [storageKey]);
  const writeSeen = useCallback(() => AsyncStorage.setItem(storageKey, "1"), [storageKey]);
  return useFirstRunHelp(visible, readSeen, writeSeen);
}

export function FormFirstRunHelp(props: Omit<FormHelpProps, "triggerLabel" | "triggerAccessibilityLabel">) {
  return <FormHelp {...props} triggerLabel="Cómo funciona" triggerAccessibilityLabel="Cómo funciona este formulario" />;
}
