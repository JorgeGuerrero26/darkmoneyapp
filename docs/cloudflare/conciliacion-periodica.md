# Conciliación de movimientos y pagos cada cinco minutos

1 de enero de 2027 · [Fase B2](../PLAN-CLOUDFLARE.md) · [Ensayo previo de cambios recientes](cambios-pagos.md)

**Conservar PostgreSQL como único escritor y dejar la opción desactivada en los clientes distribuidos.** La conciliación de los cinco minutos redujo la descarga un 99,62 % en D1 y un 99,61 % en PGlite. El tiempo de confirmación y la variación observada en el guardado impiden dar por cumplido el criterio global de rendimiento. Todo se probó con datos ficticios, sin contratar servicios, desplegar ni consultar producción.

## Qué se ha probado

- El [formato opcional](../../experiments/cloudflare/id-ranges.mjs) representa los identificadores consecutivos mediante intervalos inclusivos después de filtrar los permisos. Una baja separa dos intervalos. El cliente valida espacio, tabla, cantidad, extremos y orden antes de reconstruir la lista habitual. En la prueba solo se envían tres intervalos por colección. Se mantiene la lista original si el cliente es antiguo, hay menos de 64 IDs o más de 250.000, se superan los 512 intervalos o la fragmentación elimina el ahorro.
- El [adaptador HTTP](../../experiments/cloudflare/phase-b/http-control.mjs) activa la opción únicamente en el laboratorio. La comprobación de cinco minutos y la conciliación forzada siguen usando todos los IDs. El reloj simulado del cliente avanza 300.000 ms por ciclo. La caducidad se prueba además en los milisegundos 299.999 y 300.000. La aplicación distribuida y el esquema de Supabase permanecen intactos.
- En [D1](../../experiments/cloudflare/read.mjs), el primer intento de agrupar por una expresión duplicó casi todas las lecturas. En 100 ciclos, el contador pasó de 11.055.004 a 22.054.300. Se descartó. La versión final usa el índice de espacio e ID para localizar el primer y último movimiento y leer hasta 16 bloques de 16.384 posiciones. Los IDs posteriores llegan en filas individuales. Los pagos conservan la consulta por suscripción. Ambas listas se compactan al enviar la respuesta. Un caso separado comprueba los extremos del último bloque y el primer ID posterior, datos dispersos, el mayor entero seguro y la revocación de permisos.
- En [PostgreSQL](../../experiments/cloudflare/phase-b/reconcile-policies.sql) se probaron políticas de lectura por conjuntos sobre el esquema sintético. En [PostgreSQL 16 aislado](../../experiments/cloudflare/scale/reconciliation-postgres.test.mjs) se contaron 100.199 llamadas a la función de membresía antes y 202 después con `pg_stat_xact_user_functions`. Las listas coincidieron con todos los IDs esperados y quedaron vacías al revocar el acceso. Este control utiliza un esquema mínimo. El resto de los tiempos PostgreSQL corresponden a PGlite.
- En la primera variante de las políticas, la confirmación p95 en PGlite subió de 18,086 a 43,627 ms. Se reprodujo la consulta de novedades con `EXPLAIN ANALYZE`. El plan genérico recorría la tabla para encontrar un cambio posterior al cursor. Se configuró `force_custom_plan` únicamente en la función experimental `pull_changes_delta`. El plan con el cursor real usó `movements_ws_updated_idx` y descartó cero filas frente a 99.999 del genérico. La sesión mantiene `plan_cache_mode=auto`.

## Conciliación periódica

[Prueba de escala](../../experiments/cloudflare/scale/periodic-reconciliation.test.mjs) con SyncEngine, SQLite en memoria, HTTP de bucle local y Miniflare. Se cargaron 100.000 movimientos y 10.000 pagos sintéticos por motor, además de datos ajenos al espacio. Antes de medir se borraron dos registros de cada colección en ambos servidores. En cada una de las cinco series se verificaron los 99.998 IDs de movimientos y los 9.998 de pagos, en orden y con los huecos correctos, en cada ciclo. Las 500 conciliaciones completaron 54.998.000 comparaciones de identificadores sin divergencias, reintentos ni rechazos. Se comparan los identificadores directamente porque la precisión variable de las marcas de tiempo altera el tamaño de los cuerpos JSON.

Se ejecutaron 100 ciclos seguidos por variante usando las mismas bases ya inicializadas. Cada ciclo incluye dos peticiones y el trabajo local. La carga inicial y las aserciones posteriores quedan fuera del cronómetro. Las dos columnas de llamadas incluyen HTTP y decodificación. Los percentiles de las dos llamadas no se suman. Los bytes son los cuerpos UTF-8 acumulados de 100 ciclos sin cabeceras ni compresión de transporte. Los tiempos se expresan como mediana / p95 en ms.

|Motor y variante|Ciclo|Pagos y novedades|IDs directos|Enviados (B)|Recibidos (B)|
|---|---:|---:|---:|---:|---:|
|PGlite inicial|1.144,774 / 1.266,554|193,155 / 219,165|929,414 / 1.038,405|161.068|64.009.040|
|PGlite con políticas y plan|183,472 / 207,279|25,423 / 36,748|133,344 / 152,012|160.504|64.008.476|
|PGlite con políticas, plan e intervalos|175,347 / 190,529|24,908 / 33,650|127,202 / 139,988|163.890|248.860|
|D1 inicial|184,925 / 220,982|19,156 / 27,002|145,130 / 177,828|157.906|64.005.500|
|D1 con bloques e intervalos|54,109 / 61,162|17,122 / 22,592|16,685 / 22,302|161.300|245.900|

El p95 del ciclo bajó un 84,96 % en PGlite y un 72,32 % en D1 frente a sus propios controles. En las variantes optimizadas, D1 redujo el p95 un 67,90 % frente a PGlite y superó el objetivo del 30 % para este flujo. En PGlite, la mayor parte de la mejora se obtuvo al cambiar las políticas y el plan, antes de compactar el JSON. PGlite todavía construye la lista de IDs en PostgreSQL antes de compactarla en el adaptador. Los resultados no predicen la latencia de un teléfono con una conexión móvil.

## Guardado y confirmación

La [comparación posterior de confirmaciones](confirmacion-agrupada.md) mide también qué ocurre cuando cambia una cuenta o un pago en cada alta. Usa dos bases D1 independientes y el control PGlite en cada serie.

[Prueba de escritura](../../experiments/cloudflare/scale/worker-ledger.test.mjs) con bases nuevas de igual tamaño para cada variante. Se alternó el orden de los motores. En cada serie se guardaron 100 gastos y se repitió cada clave de deduplicación. A mitad de la serie se modificó un pago y se borró otro. Se exigió una confirmación por alta, cola vacía y coincidencia de movimientos, importes, fechas de vencimiento y saldos con PostgreSQL. La prueba por intervalos incluye también las políticas experimentales en PGlite. Tiempos en ms, mediana / p95.

|Motor y variante|Guardado local|Confirmación|Enviados (B)|Recibidos (B)|
|---|---:|---:|---:|---:|
|PGlite anterior|0,219 / 0,361|8,198 / 13,839|178.425|302.358|
|PGlite experimental|0,230 / 0,446|9,326 / 16,563|180.151|302.371|
|D1 anterior|0,226 / 0,357|12,828 / 15,993|175.775|296.355|
|D1 experimental|0,224 / 0,385|12,626 / 17,379|177.475|296.355|

Se cotejaron 100.100 movimientos y 9.999 pagos al terminar cada serie. Los saldos y registros coincidieron sin duplicados ni pérdidas. No hubo rechazos, reintentos ni envíos a revisión. Cada variante de D1 registró 15.776 lecturas y 1.500 escrituras en 100 confirmaciones. En cada serie se reutilizó la versión en 99 ocasiones y se recibió una edición y una baja en la restante.

El p95 de confirmación de D1 fue un 4,93 % mayor que el de PGlite en las variantes optimizadas. El p95 de guardado local fue 0,061 ms menor con D1 que con PGlite, pero subió 0,028 ms en D1 y 0,085 ms en PGlite frente a sus controles respectivos. La función de guardado local es idéntica y se cronometra antes de la llamada HTTP. Este ensayo no permite atribuir esas pequeñas variaciones a la base remota ni garantizar que no haya regresiones. La confirmación sigue fuera del objetivo del 30 %.

## Seguridad, compatibilidad y límites

- Pasaron las [pruebas de formato](../../experiments/cloudflare/id-ranges.test.mjs) y las [pruebas de visibilidad](../../experiments/cloudflare/phase-b/reconciliation.test.mjs). Se probaron dos usuarios con acceso individual, uno compartido y otro sin permisos, traslado de una suscripción, clientes anteriores, historial vacío, marca vigente, revocación y respuestas inválidas. No se ampliaron las concesiones a usuarios ni se modificaron políticas de escritura.
- El [ensayo de concurrencia](../../experiments/cloudflare/phase-b/attached.test.mjs) creó un gasto mientras llegaba la lista anterior. Se eliminó únicamente el movimiento ya borrado, se mantuvo el alta pendiente y después se confirmó una sola vez. La comprobación forzada y la recuperación de un pago antiguo eliminado de SQLite se probaron en ambos motores. En movimientos, el mecanismo existente retira filas obsoletas y protege envíos pendientes. No se acredita la reparación automática de cualquier daño físico del archivo local.
- Pasaron 100 pruebas del laboratorio A, 30 de B, 66 de sincronización con PostgreSQL y la de presupuestos. Se comprobaron catálogos con 1.501 registros, contactos, cálculos financieros, paridad móvil y web, movimientos y panel. Pasaron cuatro pruebas adicionales de historial y colas en Chrome y Edge, con 100 altas sintéticas por navegador, dos pestañas, reapertura y pérdida de confirmación. En B se ensayaron también GoTrue con correo local, revocación de sesión y recuperación de una copia de dos espacios y 15 tablas. Los ensayos generales se usaron para verificar la funcionalidad. Las series finales de tiempos se ejecutaron por separado al terminar.
- TypeScript y `git diff --check` pasaron. ESLint encontró los 34 errores previos por la regla `import/first` ausente y 420 advertencias, sin incidencias en los archivos modificados. No había teléfonos conectados. La [prueba en equipos reales](../OFFLINE_DEVICE_TEST.md), la interfaz web completa y el [cifrado en los binarios](../OFFLINE_ENCRYPTION.md) quedan pendientes. En este paso se modificó el laboratorio, sin generar una nueva versión de la aplicación.
- Los intervalos reducen el tráfico sobre datos consecutivos. La base sigue examinando los identificadores y el cliente aún reconstruye listas y conjuntos completos. Los datos reales pueden tener más huecos por el reparto de IDs entre espacios y dispositivos. No se midió la memoria de Supabase ni se reprodujo la alerta de la captura. Las políticas del laboratorio presuponen el esquema y los permisos del simulador. Revisar las políticas y permisos efectivos, los planes y la memoria con datos sintéticos antes de considerar una migración SQL.

## Coste y decisión

Gasto adicional de la prueba local de US$0. En 100 ciclos hubo 200 peticiones, 200 llamadas a D1, 3.000 consultas SQL y cero escrituras. Las lecturas pasaron de 11.055.004 a 11.056.600, unas 15,96 filas más por ciclo. La consulta sigue recorriendo la lista y añade unas pocas búsquedas por índice.

El mínimo publicado de [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) es US$5 al mes por cuenta. Incluye 10 millones de peticiones mensuales y 30 millones de ms de CPU. [D1](https://developers.cloudflare.com/d1/platform/pricing/) incluye 25.000 millones de filas leídas al mes. Con 110.566 lecturas por ciclo, una copia activa dos horas diarias durante 30 días generaría unas 79.607.520 lecturas y 1.440 solicitudes de conciliación. En el supuesto extremo de actividad continua serían 955.290.240 lecturas y 17.280 solicitudes. El número de ciclos crece con los clientes activos. Las conciliaciones de 27 copias de este tamaño en actividad continua ya superarían la cuota de lecturas incluida. Esta estimación excluye reanudaciones forzadas, otros flujos, CPU real, almacenamiento, autenticación, copias e impuestos. El presupuesto de US$5 sigue siendo un objetivo.

Antes de pasar a C, repetir con distribuciones fragmentadas y comprobar en iOS, Android y web la misma versión, red y región, incluidas las confirmaciones al reconectar. Medir pico de memoria y CPU en ambas bases. Para volver al control local, omitir `idRanges` y crear una base de pruebas sin `configureReconciliation`. No se necesita revertir nada en producción.

## Reproducción

Ejecutar los [comandos del laboratorio](../../experiments/cloudflare/README.md) desde la raíz, en una terminal sin credenciales y sin otros ensayos simultáneos durante las mediciones. PostgreSQL 16 requiere Docker local y la imagen en caché. Las pruebas de B necesitan además las imágenes locales de GoTrue, Mailpit y curl y la copia de pruebas del cliente web.

```powershell
$env:CI = '1'
$env:EXPO_NO_DOTENV = '1'
$env:EXPO_PUBLIC_SUPABASE_URL = ''
$env:EXPO_PUBLIC_SUPABASE_ANON_KEY = ''
node --test experiments/cloudflare/scale/reconciliation-postgres.test.mjs
node --test experiments/cloudflare/scale/periodic-reconciliation.test.mjs
node --test --test-name-pattern="100 partial|100 compact" experiments/cloudflare/scale/worker-ledger.test.mjs
node --test --test-concurrency=1 experiments/cloudflare/scale/history-versions.test.mjs experiments/cloudflare/scale/browser-queue.test.mjs
npm.cmd run test:b --prefix experiments/cloudflare
npm.cmd run verify --prefix experiments/cloudflare
npm.cmd run typecheck
npm.cmd run lint
git diff --check
```
