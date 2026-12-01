import { NetworkStatusBanner } from "@jorgeguerrero26/darkcompany-ui-native/feedback";
import { useEffect, useMemo, useState } from "react";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { useNetworkStatus } from "../../hooks/useNetworkStatus";
import { logWarn } from "../../lib/error-logger";
import {
  MIN_BLOCKED_FOR_NETWORK_WARNING,
  SLOW_AFTER_MS,
  SLOW_CHECK_INTERVAL_MS,
  countBlockedFamilies,
  isBlockingQuery,
} from "../../lib/slow-network-signal";
import { isStartupComplete } from "../../lib/startup-timing";
import { useUiStore } from "../../store/ui-store";
import { useOfflineStatus } from "../../lib/offline/react";

/** Las queries que ahora mismo dejan al usuario esperando algo que no puede ver. */
function blockedQueriesNow(queryClient: ReturnType<typeof useQueryClient>) {
  return queryClient
    .getQueryCache()
    .findAll()
    .filter((query) => query.state.fetchStatus === "fetching" && isBlockingQuery(query));
}

export function OfflineBanner() {
  const { isConnected } = useNetworkStatus();

  /**
   * Solo cuentan las queries que están cargando y **todavía no tienen datos**: son las que le
   * dejan un esqueleto en pantalla.
   *
   * Con `useIsFetching()` a secas el aviso era un falso positivo constante: cuenta también las
   * refetch en segundo plano de datos ya visibles, así que bastaba una query de fondo para que
   * a los 8 s saliera "conexión lenta" con el dashboard entero ya cargado y 143 Mbps de fibra.
   * El ancho de banda nunca fue el problema: la señal medía lo que no debía.
   *
   * Y hacen falta al menos MIN_BLOCKED_FOR_NETWORK_WARNING: ver por qué ahí.
   */
  const queryClient = useQueryClient();
  // El contador dispara el re-render; la lista se lee del caché para saber QUIÉN bloquea.
  const blockingFetches = useIsFetching({ predicate: isBlockingQuery });
  // Se cuentan FAMILIAS, no consultas: la pantalla de obligaciones monta tres de la misma
  // familia y caen juntas por la misma causa, así que pasaban el umbral que existe justo para
  // no culpar a la red cuando lo colgado es un endpoint.
  const blockedFamilies = useMemo(
    () => countBlockedFamilies(blockedQueriesNow(queryClient)),
    // blockingFetches entra a propósito: es lo que marca que la tanda cambió.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [blockingFetches, queryClient],
  );
  const isBlocked = blockedFamilies >= MIN_BLOCKED_FOR_NETWORK_WARNING;
  const [isSlow, setIsSlow] = useState(false);

  useEffect(() => {
    if (!isBlocked) {
      setIsSlow(false);
      return;
    }
    // Solo depende del booleano: así el reloj no se reinicia cada vez que entra o sale una
    // query de la tanda.
    const blockedSince = Date.now();
    // Se reevalúa en vez de decidir una sola vez: durante el arranque en frío no se avisa, y
    // con un setTimeout único un episodio que empieza durante el arranque no volvería a
    // avisar nunca aunque siguiera atascado después.
    const timer = setInterval(() => {
      // Durante el arranque hay muchas queries sin datos por definición y la app ya muestra su
      // propia pantalla de carga. Medido en el iPhone del usuario: arranques de hasta 8034 ms
      // contra un umbral de 8000 — lo cruzaba por 34 milésimas con la red perfecta. Ese era el
      // falso positivo que quedaba.
      if (!isStartupComplete()) return;
      if (Date.now() - blockedSince < SLOW_AFTER_MS) return;

      clearInterval(timer);
      setIsSlow(true);
      // Deja constancia de QUÉ lo disparó. Sin esto el aviso solo se puede depurar
      // adivinando, y adivinar ya costó dos rondas: el usuario lo veía con 143 Mbps de fibra
      // mientras las hipótesis se probaban a ciegas. Mismo patrón que el log de la válvula
      // de bootstrap.
      const blocked = blockedQueriesNow(queryClient);
      const culprits = blocked.map((query) => {
        const root = Array.isArray(query.queryKey) ? String(query.queryKey[0]) : String(query.queryKey);
        return `${root}=${query.state.status}/${query.state.fetchStatus}`;
      });
      const families = countBlockedFamilies(blocked);
      logWarn("slow-network-notice", `aviso mostrado con ${culprits.length} queries de ${families} familias`, {
        blocked: culprits.length,
        families,
        queries: culprits.join(" "),
      });
    }, SLOW_CHECK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [isBlocked, queryClient]);

  // Con el modo sin conexión activo, "sin conexión" lo dice la línea del encabezado (Revisión 54): la píldora central
  // solo queda para "tardando más de lo normal". Con el modo apagado se comporta exactamente como siempre.
  const engineReady = useOfflineStatus().availability === "ready";
  const visible = (!isConnected && !engineReady) || isSlow;
  const setNetworkBannerHeight = useUiStore((state) => state.setNetworkBannerHeight);
  return <NetworkStatusBanner visible={visible} busy={isConnected}
    message={isConnected ? "Esto está tardando más de lo normal…" : "Sin conexión"}
    onHeightChange={setNetworkBannerHeight} />;
}
