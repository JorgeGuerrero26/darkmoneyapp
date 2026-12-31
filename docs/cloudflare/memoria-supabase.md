# Supabase · Memoria y carga de DarkMoney

30 de diciembre de 2026. Pruebas con datos sintéticos en Windows, Node 26 y PostgreSQL local mediante PGlite. Cambios preparados en la rama `codex/supabase-memoria`. Producción sigue con la versión anterior. Sin migraciones remotas, contrataciones ni publicación de clientes.

**Actualización del 31 de diciembre.** La [prueba con PostgreSQL limitado a 500 MiB](escala-supabase.md#prueba-independiente-de-memoria-con-postgresql-16) redujo el volumen de las 100 comprobaciones sin borrados de 68.897.000 a 17.700 bytes con una función opcional. Ambos contenedores conservaron margen. Las diferencias iniciales de caché impiden calcular el ahorro de RAM en Supabase.

## Qué sabemos del servidor

En la captura aportada por el usuario del 30 de diciembre, de 07:54 a 08:54, el indicador de memoria comprometida muestra 1,31 GB y la alerta SEVERE. El promedio de RAM usada fue 38 %, el de CPU 6 %, el de disco ocupado 4 % y el máximo observado de conexiones 7. La gráfica de compromiso se mantiene cerca de las líneas de alerta y muestra varios picos. La captura no da el valor exacto del límite ni los cambios por segundo de las páginas enviadas a swap.

El [informe de Supabase](https://supabase.com/docs/guides/observability/reports#memory-commitment) compara la memoria comprometida por los procesos con el límite del sistema. Parte de ella puede estar todavía sin usar. La alerta amerita investigar la capacidad, incluso si la RAM media resulta moderada. Los 38 MiB de datos medidos anteriormente son otra magnitud. El [espacio de swap ocupado](https://supabase.com/kb/troubleshooting/exhaust-swap) por sí solo no mide el ritmo de intercambio con el disco.

El [diagnóstico previo](fase-b.md#diagnóstico-de-capacidad) registró 23 mensajes de cancelación por tiempo de espera en 24 horas. La ventana terminó a las 13:16:53 UTC. Si el panel usa hora de Bogotá, la captura cubre 12:54 a 13:54 UTC y solo se solapa parcialmente con esa ventana. Falta la distribución por minuto. No hay evidencia suficiente para asignar las cancelaciones a esta consulta, a la RAM, a un usuario o a una tarea.

## Qué se cambió

- [Reservas](../../supabase/migrations/20261230141000_reserve_id_blocks.sql) y [motor](../../lib/offline/sync-engine.ts). El motor envía primero la cola y repone los identificadores después. Una llamada admite hasta 14 tablas y 200 identificadores por tabla. Reutiliza las reglas de membresía de `reserve_ids`. SQLite guarda cada bloque en una sentencia, con una transacción para el lote validado. Si la RPC falta se conserva el camino anterior. Una respuesta dudosa no dispara otras 14 llamadas. Los huecos de secuencia se toleran sin reutilizar IDs.
- [Carga móvil](../../services/queries/workspace-data.ts). Con el espejo de SQLite completo y del mismo titular, se omiten las consultas de cuentas, categorías, contactos, suscripciones e ingresos fijos. Cuando una tabla no está lista o falla se vuelve a pedir esa tabla. Se mantienen las comprobaciones de membresías, los saldos, la vista financiera de contactos y el tipo de cambio. El laboratorio D1 conserva su referencia remota.
- [Concurrencia](../../lib/postgrest-reads.ts). Se permiten cuatro lecturas de lista simultáneas de los recursos principales por proceso móvil. Es un límite de solicitudes HTTP del cliente. No controla el total de conexiones de PostgreSQL. La espera consume el plazo original. Las canceladas se descartan. Las escrituras, verificaciones por ID, autenticación, almacenamiento y RPC tienen paso directo. Riesgo pendiente de medir en red móvil, una ráfaga lenta puede agotar el plazo en cola.
- [Historial](../../services/queries/catalog-history.ts) e [índices](../../supabase/migrations/20261230142000_movement_history_indexes.sql). El móvil y el resumen web continúan desde el último par de fecha e ID, conservando microsegundos. Cada historial sigue descargando las páginas completas que necesita. El índice de grupos permite incluir partes anuladas o sin suscripción. La web se probó en el directorio separado DarkMoney-cloudflare-b con los commits `353ef1d` y `cbca51b`. La copia de trabajo web original sigue intacta.
- [Tareas](../../supabase/migrations/202609130001_stagger_cron_schedules.sql). El inventario local separa resumen diario a las 21:00 de Lima, anomalías a las 22:00, limpieza a las 22:30, divisas a las 08:00 y resumen semanal los lunes a las 09:00. Se había retirado un [resumen duplicado](../../supabase/migrations/202609130002_drop_broken_duplicate_digest_cron.sql). La [sincronización de divisas](../../supabase/functions/sync-exchange-rates/index.ts) procesa pares en serie y busca los dos sentidos antes de escribir. El horario de las 08:00 coincide con el intervalo de la captura si está en hora de Bogotá. Sin evidencia de causalidad se conservan horarios y reglas de conversión. El tiempo de pg_cron para una solicitud asíncrona solo mide el despacho.

## Resultados locales

|Prueba|Antes|Después|
|---|---:|---:|
|Solicitudes para reservas en una instalación vacía|14|1|
|Consultas de la carga principal con movimientos y cinco catálogos ya hidratados|10|5|
|Máximo de lecturas de lista en una ráfaga simulada de 11|11 sin límite del cliente|4|
|Filas examinadas en movimientos para devolver la página 10|12.000|503|
|Bloques temporales escritos por esa lectura|910|0|
|Mediana de la página 10|71,47 ms|6,97 ms|
|p95 de la página 10|76,80 ms|7,90 ms|
|Filas examinadas buscando dos pagos divididos|12.000|48|

[Plan y muestra](../../supabase/tests/movement-history.test.mjs) sobre 24.000 movimientos en dos espacios, RLS activa, 256 KiB de work_mem de prueba y páginas de 500. Se usa una proyección sintética con metadatos. El primer ensayo con índice y OFFSET conservó la ordenación de 3.528 KiB. Con el cursor y los índices el plan eliminó esa ordenación. Cien repeticiones por variante tras calentar, primero el control y luego el candidato. Incluye transferencia local y conversión de cada fila a texto JSON. Comparación exacta de las 500 filas ordenadas, importes, recuentos y partes. Se rechazó el acceso entre espacios. La reducción de 89,7 % del p95 corresponde a esa página concreta. No permite extrapolar el ahorro de RAM, la latencia de la pantalla completa ni el resultado en PostgREST remoto.

La [prueba de reservas](../../experiments/cloudflare/reserve-id-blocks.test.mjs) comprobó dos motores nuevos y un cliente antiguo con SQLite independiente, más una respuesta perdida. Hubo 8.600 pares de tabla e ID distintos, sin solapar reservas. Un segundo ciclo no pidió más bloques. PostgreSQL local serializa las operaciones del rol de pruebas. Queda por probar la concurrencia en conexiones físicas distintas.

## Verificaciones

Pasaron 2.019 pruebas en 264 suites móviles, 66 casos de sincronización con PostgreSQL, 83 pruebas del laboratorio, la prueba de aislamiento de presupuestos, las pruebas nuevas de historial y capacidad, cinco de OTA y la verificación de los tres paquetes compartidos. Tras cambiar la paginación se repitieron las pruebas afectadas. Pasaron TypeScript, la compilación web con Vite, las exportaciones JavaScript para Android e iOS y la revisión de espacios en Git. No hubo instalación en dispositivos. El lint general mantiene 34 errores por la regla ausente `import/first` y 420 advertencias. El diccionario local, excluido de Git por el proyecto, documenta las dos migraciones.

La ejecución de diagnóstico detectó 23 temporizadores de Jest. Se corrigió la espera de sesión del cliente para cancelar el temporizador en cuanto termina la consulta. Las cachés creadas solo para las pruebas ya no programan limpiezas al terminar. Las cuatro suites afectadas pasaron la comprobación de recursos abiertos sin notificar temporizadores pendientes. En la prueba completa con tres procesos, Jest todavía avisó que tuvo que cerrar un proceso pese a terminar con las 2.019 pruebas correctas. Con `--runInBand` pasaron las 264 suites y Jest también avisó de una espera al terminar. Queda pendiente localizar su origen. Esto se refiere al proceso local de pruebas y al cliente, sin efecto medido en la memoria del servidor.

## Validación y reversión

1. Antes de aplicar nada, contrastar los índices reales con los dos candidatos y estimar tamaño, bloqueo y coste en escrituras. Evitar duplicar un índice equivalente. Para una tabla con actividad elegir una ventana o un procedimiento concurrente fuera de transacción. Revisar permisos de la RPC y comprobar denegación entre espacios.
2. Repetir en un entorno autorizado con el mismo dispositivo, red y carga. Comparar arranque, confirmación, guardado, errores y tiempos de espera. Capturar en UTC cada minuto Committed_AS, CommitLimit, RAM disponible, entradas y salidas de swap, espera de E/S, conexiones y cancelaciones. Comparar en intervalos equivalentes e incluir el horario de divisas. Si el compromiso se acerca al límite con carga mínima, revisar con el proveedor la capacidad base y los procesos del servicio.
3. Las [consultas de diagnóstico](../../scripts/supabase-capacity.mjs) no establecen conexiones ni ejecutan SQL automáticamente. Usan estadísticas de PostgreSQL sin solicitar textos, agregan por huella de consulta y solo exponen recuentos y tiempos de las tareas previstas. Requieren pg_stat_statements en extensions y pg_cron para la parte de tareas. Tomar deltas de temporales y tiempos sobre la misma instancia sin reinicios de estadísticas. Los máximos son acumulados. Las huellas no identifican por sí solas la causa de las cancelaciones.
4. Frenar el despliegue si aparecen diferencias de dinero, acceso indebido, duplicados, guardados más lentos o errores adicionales. En un futuro ensayo autorizado volver a los clientes previos conservando SQLite, su cola y las secuencias. Los dos cambios SQL son aditivos. La versión anterior sigue usando `reserve_ids`. Retirar únicamente los objetos nuevos tras comprobar que no tienen otros consumidores.

## Reproducción

Con las dependencias del proyecto y las de [experiments/cloudflare](../../experiments/cloudflare/README.md) instaladas, desde DarkMoneyApp ejecutar

```sh
node supabase/tests/movement-history.test.mjs --sample
node --test supabase/tests/capacity.test.mjs experiments/cloudflare/reserve-id-blocks.test.mjs
npm run test:catalog-money
npm run verify --prefix experiments/cloudflare
npm test -- --ci --maxWorkers=3
npm run typecheck
node vendor/verify.mjs
npm run test:ota
npm run lint
git diff --check
```

En la copia web, ejecutar `node scripts/test-workspace-history.mjs`, `tsc -p tsconfig.app.json --noEmit` y `vite build` con los binarios del proyecto. Se probaron también los comandos de paridad, catálogos, guardado de movimientos, recibos de suscripción, cola offline y entrega de avisos. El doble de pruebas de recibos se adaptó al nuevo cursor y se verificaron 701 pagos divididos por 14.020 unidades ficticias.

## Revisión del 31 de diciembre

**Conclusión técnica.** La comparación de las series del 30 de diciembre con los registros reveló intervalos en los que la memoria comprometida superó la capacidad indicada por el panel. Hubo lecturas de adjuntos con tiempo agotado y distintas rutas lentas. El máximo observado de espera de entrada y salida fue posterior a las cancelaciones. La hora de la captura original no tuvo cancelaciones SQL en los registros disponibles. No hay evidencia de una caída por agotamiento de memoria ni se ha identificado una causa única.

Se revisaron RAM usada, caché, swap ocupado, compromiso, CPU, disco, conexiones y eventos de cancelación. Las lecturas puntuales posteriores de PostgreSQL no mostraron bloqueos en espera. Faltan las esperas históricas por minuto y la tasa de páginas que entraron y salieron de swap. El tamaño de la base y el uso de caché no determinan la memoria disponible. El informe detallado de operaciones quedó en la máquina de trabajo, fuera de Git. Todos los cambios de esta revisión se ensayaron sin acceso a datos reales y sin publicar clientes ni migraciones.

### Cambios y pruebas

- [Analítica opcional](../../services/queries/optional-analytics.ts). La app recuerda durante cinco minutos un error PGRST205 o 42P01 que identifica la tabla de señales o la de proyecciones. La marca depende de cuenta, espacio y tabla, se conserva en memoria y no contiene filas. Se mantiene la consulta de aprendizaje. Una escritura omitida o parcial devuelve `persisted: false`. [Pruebas del panel](../../services/queries/__tests__/offline-learning-writes.test.tsx) y [aislamiento](../../services/queries/__tests__/optional-analytics.test.ts). Cuatro lecturas y dos intentos de persistencia con dos tablas ausentes requirieron dos solicitudes a esas tablas frente a doce sin la marca. Se comprobaron vencimiento, reaparición, permisos, red, otra tabla, otro usuario, otro espacio y movimientos aún pendientes. La web solo consulta la tabla de señales entre las dos opcionales.
- [Comprobantes](../../services/queries/attachments.ts). Dos consumidores de un mismo movimiento comparten lectura y firma en React Query. La clave incluye el usuario y la carpeta. Se evita mostrar datos de la clave anterior al cambiar de sesión. Los listados de detalle admiten un reintento diferido ante fallos transitorios. Los conteos del espacio no se repiten de forma automática al fallar. Se evita contar objetos repetidos entre páginas y se rechazan cursores cíclicos. El selector móvil ofrece reintentar la carga tras un error. [Pruebas de transporte](../../services/queries/__tests__/attachment-reads.test.tsx) y [vista previa](../../features/movements/components/detail/__tests__/MovementAttachmentsSheet.test.tsx). Cerrar sin cambios ya no invalida la consulta. La actualización tras subir varios archivos se dispara al concluir el lote.
- [Privacidad](../../lib/private-query-log.ts). Para las operaciones de comprobantes y analítica indicadas en el módulo se registran únicamente nombres de operación y códigos permitidos en la telemetría de React Query. La detección local de errores de sesión todavía recibe el mensaje original. Se retiró el aviso de consola que imprimía ubicación y nombre de archivo al fallar una subida. [Pruebas](../../lib/__tests__/private-query-log.test.ts).
- **Web.** En la copia aislada DarkMoney-cloudflare-b, rama `codex/supabase-memoria`, commits `ccc31d2` y `3294722`. Se verificaron TypeScript, Vite, la paridad financiera, el panel de categorías, el día de movimientos con adjuntos, historial, guardado de movimientos, recibos y cola sin conexión. Para reproducir las nuevas pruebas ejecutar `node scripts/test-dashboard-categories.mjs` y `node scripts/test-notification-day-ui.mjs`. La segunda normaliza solo los finales de línea de los modelos y simula el estado sin base local para probar la ruta de red con un cliente ficticio.
- **Sincronización.** [Resultados y contadores](medicion-b.md). El servicio de laboratorio D1 incorpora la reserva de bloques, sin habilitar escrituras en el selector de desarrollo de las aplicaciones. Se conservó el control equivalente con el cliente antiguo y el mismo motor de sincronización. Los escenarios de autenticación se ejecutaron en una red Docker interna temporal.

### Validación final

La ejecución final de `npm test -- --ci --maxWorkers=3` pasó 2.040 pruebas en 268 suites en 48,986 segundos. Jest terminó sin forzar el cierre. Se corrigió la limpieza en seis archivos de pruebas sin conexión para liberar 6 temporizadores de cinco minutos y 14 de treinta segundos. El motor de la aplicación conserva sus tiempos originales. Durante el diagnóstico, una ejecución directa de Jest sin `NODE_ENV=test` dio errores de vistas simuladas en cinco casos. Los 36 casos de las ocho suites revisadas pasaron con el comando habitual y `--detectOpenHandles`, y se volvieron a verificar en la suite completa.

Con `npm run verify --prefix experiments/cloudflare` pasaron el aislamiento de presupuestos, 66 casos de sincronización, las pruebas de dinero y movimientos y 85 pruebas del laboratorio. Con `npm run test:b --prefix experiments/cloudflare` pasaron las 12 pruebas de integración. TypeScript, `node vendor/verify.mjs` y las exportaciones locales de iOS y Android terminaron correctamente. No hubo publicación OTA, APK, IPA ni instalación en teléfonos. ESLint mantiene los 34 errores de la regla ausente `import/first` y 420 avisos de la referencia anterior.

**Pendiente.** Verificar que se mantengan los permisos y los conteos tras pérdidas de red en equipos reales, confirmar los tiempos de guardado en conexiones equivalentes y medir las páginas de swap por minuto. Una prueba en el laboratorio no acredita que haya bajado la memoria de producción. Para revertir el candidato, conservar las copias SQLite y las colas, volver al cliente anterior y mantener PostgreSQL como único escritor.
