import type { ObligationShareSummary } from "../types/domain";
import { emailField } from "./form-field-rules";

export function obligationInviteEmailField(value: string, optional = false) {
  const field = emailField(value, optional);
  const email = value.trim().toLowerCase();

  return {
    ...field,
    missing: field.missing ? "Escribe el correo del destinatario" : null,
    invalid: email.endsWith("@gmail.comj") && !field.invalid
      ? "Revisa el dominio. ¿Quisiste escribir gmail.com?"
      : field.invalid,
    serverKeys: ["invited_email"],
  };
}

/** Estado del bloque de invitación en el editor (correo + mensaje). */
export type ShareInviteFormState = {
  invitedEmail: string;
  message: string;
};

/**
 * ¿Debemos llamar a sendShareInvite al guardar el editor?
 * Alineado con la lógica web (`shouldResendShareInvite`).
 */
export function shouldResendShareInvite(
  currentShare: ObligationShareSummary | null | undefined,
  formState: ShareInviteFormState,
): boolean {
  const invitedEmail = formState.invitedEmail.trim().toLowerCase();
  const normalizedMessage = formState.message.trim();
  if (!invitedEmail) return false;
  if (!currentShare) return true;
  if (currentShare.invitedEmail.toLowerCase() !== invitedEmail) return true;
  return (
    currentShare.status === "pending" &&
    (currentShare.message ?? "").trim() !== normalizedMessage
  );
}
