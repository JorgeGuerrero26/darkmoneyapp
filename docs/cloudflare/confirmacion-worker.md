# Confirmación de movimientos en el Worker

1 de enero de 2027 · Fase B · Laboratorio local de DarkMoneyApp.

**Mantener PostgreSQL como único escritor.** La nueva ruta reduce de tres a una las peticiones para confirmar un movimiento con la copia local al día. Con 100 movimientos iniciales, la última medición dio un p95 de 26,079 ms en D1 y 14,107 ms en PostgreSQL. Para mejorar un 30 % frente a ese control se necesitarían como máximo 9,875 ms. La ventaja observada con el historial grande requiere otro control que use la [versión del historial](historial-suscripciones.md).

El [ensayo posterior con versiones en ambos motores](versiones-worker.md) repite las confirmaciones y comprueba por separado las ediciones, bajas, vencimientos y revocaciones. Es la referencia para decidir si se alcanza el objetivo.

## Cambios y compatibilidad

1. [Alta individual](../../experiments/cloudflare/write.mjs) en `49ceae3e`. Un lote D1 comprueba el permiso y el recibo, avanza la revisión del espacio, inserta el movimiento y registra el resultado. Los disparadores de la base comprueban las referencias al mismo espacio. Si falla el recibo, se revierte todo. El reloj avanza por microsegundos incluso si dos escrituras coinciden. Las operaciones de grupo conservan sus comprobaciones ordenadas.
2. [Cambios e historial](../../experiments/cloudflare/read.mjs) en `c4366ed7`. La lectura verifica la membresía dentro de la misma transacción y en cada consulta. Cuando el cliente lo pide y tiene cursor, puede recibir la primera página de pagos al terminar la descarga directa. El inicio en frío y las siguientes páginas del historial conservan la ruta separada. El selector de cuentas rechaza el historial.
3. [Confirmación con cambios](../../lib/offline/sync-engine.ts) en `58af01d4`. El [transporte HTTP local](../../experiments/cloudflare/phase-b/http-control.mjs) es el único que ofrece `pushMovementAndPull`. Para un alta independiente con copia hidratada, `push_and_pull` devuelve el recibo y la lectura en una petición. D1 ejecuta un solo lote. El control de PostgreSQL ejecuta dos operaciones sucesivas en una petición HTTP y no tiene la misma atomicidad entre escritura y lectura.
4. La lectura adjunta se usa una sola vez en el mismo ciclo. Un envío posterior, un cambio de cursores, datos ajenos, un rechazo o una respuesta sin cambios adjuntos fuerzan la lectura habitual. La reparación forzada y los clientes sin esta capacidad conservan el flujo anterior. La aplicación de producción no incorpora un transporte hacia el Worker.
5. [Validación de recibos](../../experiments/cloudflare/phase-b/attached.test.mjs) en `b4f0de85`. La prueba reprodujo que un estado desconocido se contaba como éxito. El motor comprueba la operación, el estado, la tabla, el espacio, la identidad de la fila y los campos del movimiento, incluidos los importes en céntimos. La prueba altera ocho respuestas consecutivas, mantiene el envío pendiente y confirma una sola vez al recibir el recibo válido. También comprueba un duplicado con otro ID y un importe en conflicto, además de pérdida de respuesta, revocación, cursor inválido y cambios de contexto.

Los reenvíos con el mismo identificador recuperan el recibo sin volver a escribir. Si llega una operación **distinta** con una clave de deduplicación ya registrada, el intento optimista revierte y el camino general compara los campos financieros antes de aceptar una coincidencia exacta. En el [caso de transferencia duplicada](../../experiments/cloudflare/write.test.mjs) esto cuesta tres llamadas D1 frente a las dos anteriores. Una discrepancia de importe no se acepta como coincidencia.

## Comparación de protocolos

[Prueba reproducible](../../experiments/cloudflare/phase-b/performance.test.mjs) con 100 muestras por flujo y motor, orden alternado, HTTP en bucle local, PGlite, Miniflare, SQLite en memoria, datos ficticios y reservas agrupadas en ambos lados. El escenario empieza con 100 movimientos. Por serie y servicio se concilian 200 movimientos y un saldo final de 800,00. No hubo errores ni reintentos. Cada celda contiene mediana / p95 de confirmación en milisegundos.

|Serie|Peticiones por confirmación|PostgreSQL|Worker y D1|
|---|---:|---:|---:|
|Referencia antes de los cambios, `b5b2f7ad`|3|23,816 / 37,577|31,148 / 45,135|
|Alta en un lote, consultas separadas|3|22,211 / 32,794|27,469 / 34,446|
|Historial en la misma lectura|2|13,893 / 22,116|21,191 / 24,848|
|Recibo y primera lectura juntos|1|12,625 / 19,388|14,411 / 19,414|
|Repetición aislada con validación inicial del recibo|1|12,877 / 19,732|14,554 / 19,640|
|Durante las demás pruebas|1|14,390 / 22,639|15,840 / 28,537|
|Repetición aislada con validación de estados e importes|1|8,487 / 14,107|12,491 / 26,079|

Entre la referencia y la última serie, el p95 de D1 bajó un 42,2 %. El de PostgreSQL también bajó. En la penúltima serie aislada los dos motores quedaron a menos del 1 % entre sí. En la última, D1 tardó un 84,9 % más que el control. Las series se ejecutaron en distintos momentos. La comparación entre motores dentro de cada serie alterna el orden, pero estos tiempos locales son variables. No se puede atribuir la diferencia entre series a la validación del recibo.

|Flujo en la última repetición aislada|PostgreSQL, mediana / p95 (ms)|D1, mediana / p95 (ms)|
|---|---:|---:|
|Inicio en frío|43,232 / 63,618|45,143 / 58,319|
|Inicio en caliente|4,852 / 9,194|7,394 / 12,197|
|Panel|0,119 / 0,230|0,120 / 0,223|
|Historial|0,330 / 0,650|0,313 / 0,491|
|Guardado local|0,224 / 0,445|0,210 / 0,340|
|Confirmación|8,487 / 14,107|12,491 / 26,079|
|Regreso del segundo plano|4,931 / 8,106|7,341 / 9,723|

El guardado se mide antes de la red. En la serie con otras pruebas activas, el p95 local fue de 0,651 ms para el cliente de PostgreSQL y de 0,690 ms para el de D1. Hace falta repetir en teléfonos para descartar una regresión.

### Consumo del Worker por 100 ciclos completos

|Métrica|Antes|Última variante|
|---|---:|---:|
|Peticiones HTTP|1.100|700|
|Llamadas del Worker a D1|1.800|800|
|Sentencias SQL|9.700|9.400|
|Filas leídas|46.398|52.798|
|Filas escritas|2.900|2.900|
|Bytes enviados por el cliente|591.600|575.100|
|Bytes recibidos por el cliente|11.041.180|11.050.680|

Las llamadas a D1 bajaron un 55,6 %. Se leyeron un 13,8 % más de filas con los controles de permisos y recibos dentro del lote. Los conteos abarcan los siete flujos, incluidas las reservas iniciales. Se conservan las comprobaciones de aislamiento. El laboratorio tuvo un coste adicional de US$0. El [objetivo mensual de US$5](informe.md#presupuesto-mensual) sigue pendiente de contrastar con tráfico representativo. No se contrataron servicios ni se tocó producción.

## Historial grande

La [prueba de escala](../../experiments/cloudflare/scale/worker-ledger.test.mjs) parte de 100.000 movimientos en un espacio, 100 suscripciones y 10.000 pagos. Se añadieron registros de otro espacio para comprobar el aislamiento. Se excluyeron del cronómetro la hidratación inicial, la reserva de identificadores y la comparación final. Se alternó el orden de los dos motores en 100 vueltas con la copia ya cargada. Cada confirmación se hizo en una petición HTTP.

|Serie y motor|Guardado local, mediana / p95 (ms)|Confirmación, mediana / p95 (ms)|
|---|---:|---:|
|Primera serie válida, PostgreSQL|0,429 / 0,704|377,668 / 456,776|
|Primera serie válida, D1|0,423 / 0,621|42,320 / 47,546|
|Validación final, PostgreSQL|0,246 / 0,525|193,726 / 255,655|
|Validación final, D1|0,242 / 0,565|24,979 / 39,764|

Cada vuelta guardó un gasto de 1,23 y repitió la misma clave local antes de confirmar. En la vuelta 51 se actualizó un pago de 19,29 a 19,36 y se eliminó otro. Cada cliente comprobó la edición y la baja en esa vuelta. Con un saldo inicial de cuenta de 500,00, los registros contabilizados sumaron 57.429,72 de entradas y 70.285,89 de salidas antes de las altas. El saldo pasó de −12.356,17 a −12.479,17 en cada copia. Se confirmó un movimiento por vuelta sin duplicados, errores, rechazos, reintentos ni revisiones. Ambas colas quedaron vacías.

Se compararon PostgreSQL, D1 y las dos copias SQLite. Los 100.100 movimientos coincidieron por ID, espacio, tipo, estado, fecha con microsegundos, cuentas, importes, descripción y clave de deduplicación. Los 9.999 pagos restantes coincidieron por ID, suscripción e importe esperado. La prueba no compara campos vacíos ni fechas de auditoría generadas por cada servidor. Se descartó una ejecución en la que los datos de partida diferían. Un parámetro numérico de SQLite producía `synthetic-1.0` y PostgreSQL generaba `synthetic-1`. El generador ahora convierte el índice a entero y exige la descripción exacta antes de medir.

En la serie final, D1 redujo el p95 de confirmación un 84,4 % frente al control. El guardado local previo a la red tardó 0,040 ms más en el p95 del cliente de D1. Se usa el mismo código SQLite en ambos clientes. Esta serie no acredita el criterio completo de rendimiento acordado.

En las 100 confirmaciones se midieron 100 llamadas a D1, 1.900 sentencias, 1.075.150 filas leídas y 1.500 escritas. El cliente de D1 envió 165.079 bytes y recibió 5.191.809. El de PostgreSQL envió 167.914 y recibió 5.198.386. Estas cifras excluyen la carga inicial. Reenviar unos 10.000 identificadores en cada confirmación sigue siendo costoso incluso cuando el gasto no afecta a ningún pago.

**Alcance de la comparación.** El control ejecuta PostgreSQL dentro de Node con PGlite. D1 usa Miniflare. Los dos devuelven los identificadores completos de pagos vigentes en `live_ids`. PostgreSQL usa `pull_changes_delta(..., true)`. La variante `pull_changes_with_history` ya ensayada en PostgreSQL evita repetir esa lista si la versión coincide. La ventaja del Worker en esta prueba no demuestra una ventaja sobre ese control optimizado, una reducción de RAM en Supabase ni una mejora en teléfonos.

## Verificación y pasos pendientes

- En la primera pasada de verificación pasaron presupuesto, 66 pruebas de sincronización con PostgreSQL, importes de catálogos, movimientos, 14 entradas de cuentas, panel y paridad, 91 casos del laboratorio A y 19 de B. La prueba con una credencial ficticia incorrecta recibió HTTP 401 durante el desarrollo. Se corrigió el cliente de prueba para usar la sesión autorizada y se conservaron las comprobaciones de acceso.
- Pasaron 2.030 pruebas Jest en 265 suites. Se excluyeron cuatro archivos que pueden cargar datos financieros locales. También pasaron la verificación de tres paquetes compartidos y las seis pruebas del exportador.
- Después de reforzar la validación del recibo se repitieron los 66 casos de sincronización, los cinco casos de recuperación y validación de la confirmación conjunta, la medición de siete flujos y la prueba de escala.
- La [cola web](../../experiments/cloudflare/scale/browser-queue.test.mjs) de la copia de pruebas `3294722` se volvió a verificar en Chrome 159.0.8154.113 y Edge 159.0.4402.78. Por navegador, 100 altas en IndexedDB, dos pestañas, cierre y reapertura sin conexión, pérdida del primer recibo y un reenvío. La mediana y el p95 de encolado local fueron 1,0 y 1,4 ms en Chrome, 0,7 y 0,9 ms en Edge. Se conservaron las colas de otro usuario y otro espacio. En ambos casos PostgreSQL y el cliente SQLite terminaron con los mismos 100 gastos por 149,50 y saldo 350,50. Se usaron perfiles efímeros y un adaptador local al servidor de pruebas. La interfaz completa y el transporte web de producción quedan fuera de este ensayo.
- Se exportaron ambos paquetes Hermes localmente. En iOS y Android se comprobó la presencia de `sync_live_ids`, `pull_changes` y `push_batch` y la ausencia de `pull_changes_delta`, `pull_changes_with_history`, `sync_live_ids_since` y `push_and_pull`.
- ESLint sigue bloqueado por 34 errores de regla ausente `import/first` y registra 420 advertencias. No se cambiaron las reglas.
- La ruta adjunta se activa únicamente en el laboratorio. Para volver al flujo anterior basta con omitir esa capacidad en el transporte. No hubo cambios de esquema, despliegues, compras ni traslado de datos reales.
- Para la siguiente comparación local conviene usar la versión del historial en ambos motores y medir la ruta con cambios, sin cambios, al caducar la marca y tras revocar permisos. Mantener 100 repeticiones por flujo y el umbral acordado del 30 % en p95 frente al control contemporáneo, sin empeorar guardado ni errores.
- No se detectaron teléfonos conectados. Quedan abiertas la [prueba física](../OFFLINE_DEVICE_TEST.md), la verificación del cifrado en los binarios reales y la comparación en condiciones de red y carga equivalentes. No se tocaron pestañas, listas ni gestos.

## Reproducción

Desde la raíz con las [dependencias locales](../../experiments/cloudflare/README.md) instaladas. Ejecutar las mediciones en serie, sin otros procesos de prueba. Para la referencia anterior usar `b5b2f7ad` con el patrón `grouped reservations`. Para repetir las dos últimas series, usar `b4f0de85` y el patrón `attached changes` en la prueba de rendimiento, seguido de la prueba de escala.

```powershell
# Usar una terminal temporal, sin credenciales ni opciones experimentales activas.
$env:CI = '1'
$env:EXPO_NO_DOTENV = '1'
$env:EXPO_PUBLIC_SUPABASE_URL = ''
$env:EXPO_PUBLIC_SUPABASE_ANON_KEY = ''
node --test --test-name-pattern="grouped reservations|joined history|attached changes" experiments/cloudflare/phase-b/performance.test.mjs
node --test experiments/cloudflare/phase-b/attached.test.mjs
node --test experiments/cloudflare/scale/worker-ledger.test.mjs
# La cola web requiere la copia indicada en el README, Chrome y Edge.
node --test experiments/cloudflare/scale/browser-queue.test.mjs
npm.cmd run verify --prefix experiments/cloudflare
# Requiere la copia web de pruebas, Docker local e imágenes previamente descargadas.
npm.cmd run test:b --prefix experiments/cloudflare
node node_modules/jest/bin/jest.js --ci --maxWorkers=2 --testPathIgnorePatterns 'node_modules|real-data-parity|phase3-calculations'
node vendor/verify.mjs
npm.cmd run test:ota
node node_modules/expo/bin/cli export --platform android --platform ios --max-workers 2 --output-dir .tmp/worker01-exports-final
npm.cmd run typecheck
npm.cmd run lint
git diff --check
```
