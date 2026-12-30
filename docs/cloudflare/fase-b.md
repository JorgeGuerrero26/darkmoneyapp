# Fase B · Ensayo local de integración

30-12-2026. Alcance acordado con el usuario, exclusivamente local, sin despliegue ni contratación. Criterio acordado antes de medir, 100 repeticiones por flujo, reducción mínima del 30 % en el p95 de los flujos lentos, sin empeorar guardado ni errores. La aprobación en dispositivos sigue siendo independiente.

## Identidad y límites

[Ensayo](../../experiments/cloudflare/phase-b/auth.test.mjs) con PostgreSQL 16, GoTrue v2.200.0 de Supabase, Mailpit v1.27.8 y curl 8.16.0 en Docker. Red interna por ejecución, sin puertos publicados, sin logs de contenedores, claves aleatorias nuevas y volumen temporal. El correo se queda en Mailpit. Al finalizar se eliminan contenedores y red. Worker en Miniflare con verificación de firma, emisor, audiencia, caducidad y consulta de usuario a GoTrue. El verificador sustituye las sesiones ficticias de A en este ensayo. [Límite local](../../experiments/cloudflare/phase-b/limits.mjs) de 20.000 intentos por ejecución de autenticación, alarma al 80 % y bloqueo al 100 %. Sin importes, tokens, identificadores ni cuerpos en los contadores. No impone un límite de facturación en un proveedor.

Pasaron alta y confirmación de correo, contraseña, rechazo de credenciales previas, renovación, caducidad real, cierre local, revocación, recuperación por enlace y baja. El UUID se conserva. La baja se refiere a Auth y no prueba el borrado de archivos o del libro. Mantener Supabase Auth y el identificador original. Conservar el almacén de sesión instalado, renovar con el emisor original, verificar [estado de la sesión](https://supabase.com/docs/guides/auth/sessions) y membresía en cada petición. Un token caducado no autoriza envíos. Aislar colas por identidad y exigir reautenticación del mismo titular antes de reintentar. No importar claves locales ni sesiones a D1. Google necesita una prueba interactiva externa que queda fuera del alcance local.

## Diagnóstico de capacidad

La consulta de solo lectura de estadísticas técnicas a las 13:16:53 UTC del 30-12-2026, antes de restringir el resto del ensayo a local, mostró 39.824.531 bytes de base, 224 MB configurados de shared_buffers, 5 conexiones de cliente observadas, límite configurado de 60 y cero bloqueos en espera en ese instante. En la ventana anterior de 24 horas hubo 23 mensajes de cancelación por tiempo de espera entre 109 eventos PostgreSQL, sin mensajes de falta de memoria ni de interbloqueo.

El contador acumulado de temporales era 1.003.587.246.022 bytes desde el 12-02-2026. No equivale a ocupación actual ni identifica el origen del retraso. No se obtuvieron series de RAM disponible, swap, CPU, IOPS, colas y conexiones simultáneas para esas cancelaciones. La caché configurada tampoco indica RAM libre. Falta correlacionar deltas por minuto de [Metrics API](https://supabase.com/docs/guides/telemetry/metrics) o del panel con cancelaciones UTC antes de decidir si conviene cambiar de capacidad. No atribuir la lentitud a RAM con estos datos.
