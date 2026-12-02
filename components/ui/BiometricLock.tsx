import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { Fingerprint } from "lucide-react-native";
import * as LocalAuthentication from "expo-local-authentication";
import AsyncStorage from "@react-native-async-storage/async-storage";

import { useUiStore } from "../../store/ui-store";
import { useAuth } from "../../lib/auth-context";
import { logInfo, logWarn } from "../../lib/error-logger";
import { LockOverlay } from "@jorgeguerrero26/darkcompany-ui-native/controls/LockOverlay";
import { COLORS } from "../../constants/theme";

const BG_TIMESTAMP_KEY = "darkmoney_bg_timestamp";
const LOCK_TIMEOUT_MS = 3_600_000; // 1 hora en background → cierre de sesión
/** Tras login/registro: ignorar el timeout (Samsung Pass / autofill ponen la app en `inactive` un rato). */
const POST_LOGIN_GRACE_MS = 120_000;

/**
 * Maneja el bloqueo de seguridad de la app:
 * - Kill + reabrir con sesión ya restaurada → requiere reautenticación (no aplica tras login nuevo sin timestamp de background)
 * - Background real > 10s → requiere reautenticación
 * - Background ≤ 10s → continúa sin interrumpir
 *
 * Importante: NO usar el estado `inactive` para el cronómetro. En Android (p. ej. Samsung “guardar contraseña”)
 * la app pasa a `inactive` sin ir a background; si guardáramos timestamp ahí, >10s en el diálogo cerraría sesión.
 *
 * Reautenticación:
 * - Si biometría activada y disponible → muestra overlay de huella
 * - Si no → cierra sesión y redirige al login
 */
export function BiometricLock() {
  const { isBiometricLocked, biometricEnabled, setBiometricLocked } = useUiStore();
  const { session, hadSessionAtLaunchRef } = useAuth();

  // Previene que el chequeo inicial se dispare más de una vez por ciclo de vida
  const initialCheckDone = useRef(false);
  const prevUserIdRef = useRef<string | null>(null);
  const postLoginGraceUntilRef = useRef(0);
  const authenticationInFlightRef = useRef(false);
  const [isAuthenticating, setIsAuthenticating] = useState(false);
  const [authenticationError, setAuthenticationError] = useState("");

  // Login/registro en esta apertura (no sesión restaurada al arrancar): gracia para diálogos del sistema
  useEffect(() => {
    const uid = session?.user?.id ?? null;
    const prev = prevUserIdRef.current;
    prevUserIdRef.current = uid;
    if (uid && prev === null && !hadSessionAtLaunchRef.current) {
      postLoginGraceUntilRef.current = Date.now() + POST_LOGIN_GRACE_MS;
    }
    if (!uid) {
      postLoginGraceUntilRef.current = 0;
    }
    // hadSessionAtLaunchRef: ref mutable; leemos .current en cada cambio de usuario
  }, [session?.user?.id]);

  // ── Helpers ────────────────────────────────────────────────────────────────

  const authenticate = useCallback(async () => {
    // La propia hoja de Face ID cambia AppState inactive → active. Sin este guard,
    // un segundo intento cancela al anterior y ambos quedan en un bucle de system_cancel.
    if (authenticationInFlightRef.current) return;
    authenticationInFlightRef.current = true;
    setIsAuthenticating(true);
    setAuthenticationError("");

    try {
      const hasHardware = await LocalAuthentication.hasHardwareAsync();
      const isEnrolled = await LocalAuthentication.isEnrolledAsync();

      if (!hasHardware || !isEnrolled) {
        setBiometricLocked(false);
        return;
      }

      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: "Confirma tu identidad para acceder",
        fallbackLabel: "Usar contraseña",
        disableDeviceFallback: false,
      });

      if (result.success) {
        setBiometricLocked(false);
        return;
      }

      logWarn("biometric_lock", "authentication rejected", { error: result.error });
      setAuthenticationError(
        result.error === "user_cancel"
          ? "Autenticación cancelada. Toca Desbloquear para intentar de nuevo."
          : "No pudimos confirmar tu identidad. Intenta de nuevo.",
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logWarn("biometric_lock", "authentication failed", { error: message });
      setAuthenticationError("No pudimos abrir la verificación. Intenta de nuevo.");
    } finally {
      authenticationInFlightRef.current = false;
      setIsAuthenticating(false);
    }
  }, [setBiometricLocked]);

  const requireReauth = useCallback(async () => {
    if (!session) return;

    // Sin biometría activada NO hay nada que reautenticar. Antes esta rama caía
    // en signOut() y produjo cierres silenciosos al volver tras >1h en background
    // o tras kill+reapertura con BG_TIMESTAMP guardado.
    if (!biometricEnabled) {
      logInfo("biometric_lock", "requireReauth skipped: biometric disabled");
      return;
    }

    const hasHardware = await LocalAuthentication.hasHardwareAsync();
    const isEnrolled = await LocalAuthentication.isEnrolledAsync();
    if (hasHardware && isEnrolled) {
      logInfo("biometric_lock", "requireReauth -> showing biometric prompt");
      setBiometricLocked(true);
      void authenticate();
    }
    // Si biometría está activada pero el hardware/enrollment ya no está disponible
    // (huellas borradas del SO, etc.), no forzamos signOut: el usuario puede salir
    // manualmente. Evita lockouts inesperados.
  }, [session, biometricEnabled, setBiometricLocked, authenticate]);

  // ── Chequeo al iniciar (kill + reabrir) ───────────────────────────────────

  useEffect(() => {
    if (!session || initialCheckDone.current) return;
    initialCheckDone.current = true;

    // Si hay timestamp de background guardado, revisar si expiró
    void (async () => {
      const stored = await AsyncStorage.getItem(BG_TIMESTAMP_KEY);

      if (stored) {
        const elapsed = Date.now() - parseInt(stored, 10);
        await AsyncStorage.removeItem(BG_TIMESTAMP_KEY);
        if (elapsed > LOCK_TIMEOUT_MS && Date.now() >= postLoginGraceUntilRef.current) {
          void requireReauth();
        }
        // Elapsed ≤ 10s: volvió rápido, no hace falta reauth
      } else {
        // Sin timestamp: cold start sin pasar por background, o primer login (nunca se guardó BG).
        // Solo reautenticar si ya había sesión al arrancar Y biometría está activada.
        // Sin biometría no hay nada que proteger → dejar pasar sin signout forzado.
        if (hadSessionAtLaunchRef.current && biometricEnabled) {
          void requireReauth();
        }
      }
    })();
  }, [session, requireReauth]);

  // ── AppState: background / foreground ─────────────────────────────────────

  useEffect(() => {
    const subscription = AppState.addEventListener("change", async (nextState) => {
      // Solo `background`: `inactive` incluye hojas del sistema (guardar contraseña, permisos, etc.)
      if (nextState === "background") {
        await AsyncStorage.setItem(BG_TIMESTAMP_KEY, String(Date.now()));
      } else if (nextState === "active") {
        const { isBiometricLocked: locked } = useUiStore.getState();

        if (locked) {
          // La hoja biométrica también provoca este `active`. Relanzarla aquí crea dos
          // LAContext que iOS cancela entre sí. Si el usuario canceló, reintenta con el botón.
          return;
        }

        // Revisar si el tiempo en background superó el límite
        const stored = await AsyncStorage.getItem(BG_TIMESTAMP_KEY);
        if (!stored) return;

        const elapsed = Date.now() - parseInt(stored, 10);
        await AsyncStorage.removeItem(BG_TIMESTAMP_KEY);

        if (elapsed > LOCK_TIMEOUT_MS && Date.now() >= postLoginGraceUntilRef.current) {
          void requireReauth();
        }
      }
    });

    return () => subscription.remove();
  }, [authenticate, requireReauth]);

  // ── Overlay de bloqueo biométrico ─────────────────────────────────────────

  if (!isBiometricLocked) return null;

  return (
    <LockOverlay
      icon={<Fingerprint size={44} color={COLORS.primary} strokeWidth={1.5} />}
      title="App bloqueada"
      subtitle={"Confirma tu identidad para\ncontinuar usando DarkMoney"}
      error={authenticationError}
      actionLabel="Desbloquear"
      busyLabel="Verificando…"
      busy={isAuthenticating}
      onAction={() => void authenticate()}
    />
  );
}
