import { CheckCircle2 } from "lucide-react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useOriginBackNavigation } from "../../hooks/useOriginBackNavigation";
import { useAuth } from "../../lib/auth-context";
import { humanizeError } from "../../lib/errors";
import {
  cancelObligationInviteScheduledReminder,
  scheduleObligationInviteDeferredReminder,
} from "../../lib/obligation-invite-local-notif";
import { setPendingObligationInviteToken } from "../../lib/pending-obligation-invite";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { ScreenHeader } from "../layout/ScreenHeader";
import { formatCurrency } from "../ui/AmountDisplay";
import { useToast } from "../../hooks/useToast";
import { COLORS, FONT_SIZE, FONT_WEIGHT, RADIUS, SPACING } from "../../constants/theme";
import {
  loadObligationInvite,
  ObligationInvitePreviewError,
  respondToObligationInvite,
  type ObligationInvitePreview,
} from "../../services/obligation-invites";

type Props = {
  token: string;
};

export function ObligationInviteFlow({ token }: Props) {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { session, isLoading: isAuthLoading } = useAuth();
  const { handleBack } = useOriginBackNavigation({
    defaultRoute: session ? "/notifications" : "/(auth)/login",
  });
  const { showToast, showErrorToast } = useToast();

  const [isLoading, setIsLoading] = useState(true);
  const [invite, setInvite] = useState<ObligationInvitePreview | null>(null);
  const [loadError, setLoadError] = useState<ObligationInvitePreviewError | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [isAccepting, setIsAccepting] = useState(false);
  const [isDeclining, setIsDeclining] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [alreadyAccepted, setAlreadyAccepted] = useState(false);
  const [declined, setDeclined] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void loadObligationInvite(token, signal).then((preview) => {
      if (signal.aborted) return;
      setInvite(preview);
      setAlreadyAccepted(preview.status === "accepted");
    }).catch((error: unknown) => {
      if (signal.aborted) return;
      setLoadError(error instanceof ObligationInvitePreviewError
        ? error
        : new ObligationInvitePreviewError(humanizeError(error), true));
    }).finally(() => {
      if (!signal.aborted) setIsLoading(false);
    });
    return () => controller.abort();
  }, [loadAttempt, token]);

  useEffect(() => {
    if (!accepted) return;
    const timer = setTimeout(() => router.replace("/(app)/obligations"), 1500);
    return () => clearTimeout(timer);
  }, [accepted, router]);

  function retryLoad() {
    setIsLoading(true);
    setLoadError(null);
    setLoadAttempt((attempt) => attempt + 1);
  }

  async function handleAccept() {
    if (!session) {
      await setPendingObligationInviteToken(token);
      router.replace("/(auth)/login");
      return;
    }
    setActionError(null);
    setIsAccepting(true);
    try {
      const data = await respondToObligationInvite(token, "accept");
      if (!data?.ok && !data?.alreadyAccepted) {
        throw new Error(data?.error ?? "Error al aceptar");
      }
      await cancelObligationInviteScheduledReminder(token);
      void queryClient.invalidateQueries({ queryKey: ["pending-obligation-share-invites"] });
      void queryClient.invalidateQueries({ queryKey: ["workspace-snapshot"] });
      void queryClient.invalidateQueries({ queryKey: ["obligation-shares"] });
      void queryClient.invalidateQueries({ queryKey: ["shared-obligations"] });
      void queryClient.invalidateQueries({ queryKey: ["notifications"] });
      if (data?.alreadyAccepted) {
        showToast("Esta solicitud ya estaba aceptada", "info");
        setAlreadyAccepted(true);
        return;
      }
      showToast("Acceso concedido", "success");
      setAccepted(true);
    } catch (err: unknown) {
      setActionError(humanizeError(err));
      showErrorToast("No se pudo aceptar la invitación", err);
    } finally {
      setIsAccepting(false);
    }
  }

  async function handleDecline() {
    if (!session) {
      await setPendingObligationInviteToken(token);
      router.replace("/(auth)/login");
      return;
    }
    setActionError(null);
    setIsDeclining(true);
    try {
      const data = await respondToObligationInvite(token, "decline");
      if (data?.alreadyAccepted) {
        showToast("Esta solicitud ya estaba aceptada", "info");
        setAlreadyAccepted(true);
        return;
      }
      if (!data?.ok && !data?.alreadyDeclined) {
        throw new Error(data?.error ?? "No se pudo rechazar la solicitud");
      }
      await cancelObligationInviteScheduledReminder(token);
      void queryClient.invalidateQueries({ queryKey: ["pending-obligation-share-invites"] });
      void queryClient.invalidateQueries({ queryKey: ["notifications"] });
      showToast(data?.alreadyDeclined ? "Esta solicitud ya estaba rechazada" : "Solicitud rechazada", "success");
      setDeclined(true);
    } catch (err: unknown) {
      setActionError(humanizeError(err));
      showErrorToast("No se pudo rechazar la solicitud", err);
    } finally {
      setIsDeclining(false);
    }
  }

  async function handleDefer() {
    await scheduleObligationInviteDeferredReminder(token, 3600);
    handleBack();
  }

  return (
    <View style={[styles.screen, { paddingTop: insets.top }]}>
      <ScreenHeader title="Obligación compartida" onBack={handleBack} />

      <View style={styles.content}>
        {isLoading ? (
          <ActivityIndicator color={COLORS.primary} size="large" />
        ) : loadError ? (
          <Card>
            <Text style={styles.errorText} accessibilityRole="alert">{loadError.message}</Text>
            {loadError.retryable ? <Button label="Reintentar" onPress={retryLoad} style={styles.mt} /> : null}
            <Button label="Volver" variant="secondary" onPress={handleBack} style={styles.mt} />
          </Card>
        ) : alreadyAccepted ? (
          <View style={styles.centered}>
            <CheckCircle2 size={56} color={COLORS.primary} />
            <Text style={styles.successText}>Solicitud ya aceptada</Text>
            <Text style={styles.hint}>
              Este registro ya está disponible en Créditos y deudas.
            </Text>
            <Button
              label="Ver créditos y deudas"
              onPress={() => router.replace("/(app)/obligations")}
              style={styles.mt}
            />
          </View>
        ) : accepted ? (
          <View style={styles.centered}>
            <CheckCircle2 size={56} color={COLORS.primary} />
            <Text style={styles.successText}>¡Acceso concedido!</Text>
            <Text style={styles.hint}>Te llevamos a Créditos y deudas…</Text>
          </View>
        ) : declined ? (
          <View style={styles.centered}>
            <Text style={styles.successText}>Solicitud rechazada</Text>
            <Text style={styles.hint}>
              La invitación fue cerrada y ya no aparecerá como pendiente.
            </Text>
            <Button
              label="Volver a notificaciones"
              variant="secondary"
              onPress={() => router.replace("/notifications")}
              style={styles.mt}
            />
          </View>
        ) : invite ? (
          <Card>
            <Text style={styles.label}>
              {invite.direction === "receivable" ? "Solicitud de deuda" : "Solicitud de crédito"}
            </Text>
            <Text style={styles.title}>{invite.title}</Text>
            <Text style={styles.detail}>
              {invite.direction === "receivable" ? "Por cobrar" : "Por pagar"} · {invite.counterparty}
            </Text>
            <Text style={styles.amount}>
              {formatCurrency(
                invite.currentPrincipalAmount ?? invite.principalAmount,
                invite.currencyCode,
              )}
            </Text>
            <Text style={styles.detail}>
              Pendiente: {formatCurrency(invite.pendingAmount, invite.currencyCode)}
            </Text>
            {invite.message ? (
              <Text style={styles.inviteMessage}>{invite.message}</Text>
            ) : null}
            {!session && !isAuthLoading ? (
              <Text style={styles.loginHint}>Inicia sesión para aceptar la invitación.</Text>
            ) : null}
            <View style={styles.actionGroup}>
              <Text style={styles.actionTitle}>¿Deseas agregar este registro?</Text>
              <Text style={styles.actionBody}>
                Si aceptas, aparecerá en Créditos y deudas en modo compartido. Si no reconoces la solicitud,
                puedes rechazarla.
              </Text>
              {actionError ? <Text style={styles.errorText} accessibilityRole="alert">{actionError}</Text> : null}
              <Button
                label={session ? "Aceptar y ver créditos/deudas" : "Iniciar sesión y aceptar"}
                onPress={() => void handleAccept()}
                loading={isAccepting}
                disabled={isAuthLoading || isDeclining}
                style={styles.actionBtn}
              />
              <Button
                label="Rechazar solicitud"
                variant="secondary"
                onPress={() => void handleDecline()}
                loading={isDeclining}
                disabled={isAuthLoading || isAccepting}
                style={styles.actionBtn}
              />
              <Button
                label="Decidir después"
                variant="secondary"
                onPress={() => void handleDefer()}
                disabled={isAccepting || isDeclining}
                style={styles.actionBtn}
              />
              <Text style={styles.actionFootnote}>
                También podrás responder desde el módulo Notificaciones.
              </Text>
            </View>
          </Card>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: COLORS.bg },
  content: { flex: 1, justifyContent: "center", padding: SPACING.lg },
  centered: { alignItems: "center", gap: SPACING.md },
  label: { fontSize: FONT_SIZE.sm, color: COLORS.textMuted, marginBottom: SPACING.xs },
  title: {
    fontSize: FONT_SIZE.xxl,
    fontWeight: FONT_WEIGHT.bold,
    color: COLORS.text,
    marginBottom: SPACING.sm,
  },
  detail: { fontSize: FONT_SIZE.sm, color: COLORS.textMuted, marginBottom: 2 },
  amount: {
    fontSize: FONT_SIZE.xl,
    fontWeight: FONT_WEIGHT.bold,
    color: COLORS.text,
    marginVertical: SPACING.sm,
  },
  inviteMessage: {
    marginTop: SPACING.md,
    padding: SPACING.sm,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: COLORS.primary + "30",
    backgroundColor: COLORS.primary + "12",
    color: COLORS.storm,
    fontSize: FONT_SIZE.sm,
    lineHeight: 20,
  },
  errorText: { color: COLORS.danger, fontSize: FONT_SIZE.sm },
  successText: { fontSize: FONT_SIZE.xl, fontWeight: FONT_WEIGHT.bold, color: COLORS.success },
  hint: { fontSize: FONT_SIZE.sm, color: COLORS.textMuted },
  loginHint: {
    marginTop: SPACING.md,
    fontSize: FONT_SIZE.sm,
    color: COLORS.warning,
  },
  actionGroup: {
    marginTop: SPACING.lg,
    paddingTop: SPACING.md,
    borderTopWidth: 1,
    borderTopColor: "rgba(244,241,236,0.08)",
  },
  actionTitle: {
    fontSize: FONT_SIZE.md,
    fontWeight: FONT_WEIGHT.bold,
    color: COLORS.text,
    marginBottom: SPACING.xs,
  },
  actionBody: {
    fontSize: FONT_SIZE.sm,
    color: COLORS.textMuted,
    lineHeight: 20,
    marginBottom: SPACING.sm,
  },
  actionBtn: { marginTop: SPACING.sm },
  actionFootnote: {
    marginTop: SPACING.md,
    fontSize: FONT_SIZE.xs,
    color: COLORS.textDisabled,
    textAlign: "center",
  },
  mt: { marginTop: SPACING.md },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.65)",
    justifyContent: "center",
    padding: SPACING.lg,
  },
  modalCard: {
    backgroundColor: COLORS.bgCard,
    borderRadius: RADIUS.xl,
    padding: SPACING.lg,
    borderWidth: 1,
    borderColor: "rgba(244,241,236,0.08)",
  },
  modalTitle: {
    fontSize: FONT_SIZE.lg,
    fontWeight: FONT_WEIGHT.bold,
    color: COLORS.text,
    marginBottom: SPACING.sm,
  },
  modalBody: { fontSize: FONT_SIZE.sm, color: COLORS.textMuted, lineHeight: 20, marginBottom: SPACING.md },
  modalBtn: { marginTop: SPACING.sm },
  modalFootnote: {
    marginTop: SPACING.md,
    fontSize: FONT_SIZE.xs,
    color: COLORS.textDisabled,
    textAlign: "center",
  },
});
