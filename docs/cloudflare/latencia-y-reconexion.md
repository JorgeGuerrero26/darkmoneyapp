# Confirmación de gastos y recuperación de la cola sin conexión

**Decisión del 1 de enero de 2027.** Mantener las escrituras de la aplicación en Supabase. El envío agrupado de diez movimientos independientes acelera la reconexión en el laboratorio. La confirmación de un gasto individual sigue siendo más lenta en D1 local. Falta verificar el guardado en dispositivos y el coste total. Los cambios afectan solo al laboratorio.

Cada tabla muestra **mediana / p95 en milisegundos**. Se realizaron dos series con bases nuevas, 100 observaciones por combinación de motor y cliente en cada serie. Se alternó el orden de los motores y se excluyeron la carga inicial, el calentamiento y la reserva de identificadores. Se usaron datos ficticios con 100.000 movimientos y 10.000 pagos de suscripciones por espacio medido. Las comparaciones de tiempo usan PostgreSQL en PGlite y D1 en Miniflare, ambos por HTTP local. El percentil 95 es la observación 95 al ordenar las 100 muestras. Se calcula para cada columna por separado.

## Reconexión con diez movimientos

Se ejecutó el [motor de sincronización móvil](../../lib/offline/sync-engine.ts) con SQLite en Node. En cada ciclo se guardaron siete gastos contabilizados de 1,23, dos ingresos de 2,01 y un gasto pendiente de 1,23. Se repitió el primer guardado con la misma clave y se comprobaron diez operaciones en cola y cero peticiones antes de reconectar. El guardado medido comprende las diez altas originales. La recuperación empieza al llamar a `syncNow` con `forceReconcile` y termina cuando el motor finaliza la sincronización.

| Serie | Motor | Guardar diez | Enviar cola | Cambios e historial | IDs vigentes | Reconexión completa |
|---|---|---:|---:|---:|---:|---:|
| 1 | PostgreSQL | 1,122 / 1,575 | 7,429 / 9,200 | 17,539 / 20,946 | 89,425 / 102,163 | 130,195 / 149,221 |
| 1 | D1 anterior | 1,069 / 1,511 | 45,550 / 55,019 | 11,669 / 14,906 | 11,744 / 16,280 | 84,587 / 99,673 |
| 1 | D1 agrupado | 1,086 / 1,617 | 11,162 / 14,062 | 11,544 / 20,526 | 11,747 / 14,561 | 50,671 / 59,825 |
| 2 | PostgreSQL | 1,070 / 1,483 | 7,288 / 8,855 | 17,344 / 19,558 | 87,036 / 99,212 | 127,579 / 145,719 |
| 2 | D1 anterior | 1,046 / 1,515 | 41,666 / 49,160 | 11,064 / 13,630 | 11,537 / 13,707 | 80,233 / 96,815 |
| 2 | D1 agrupado | 1,038 / 1,369 | 10,498 / 14,133 | 11,359 / 13,748 | 11,609 / 13,413 | 48,875 / 53,921 |

El p95 de la reconexión completa bajó **39,98 % y 44,31 % frente a D1 anterior** y 59,91 % y 63,00 % frente a PGlite. En PGlite dominó la consulta de identificadores vigentes. Esta diferencia influye mucho en la comparación entre motores. El envío por sí solo siguió siendo más rápido en PostgreSQL. El guardado local usa el mismo código en las tres variantes. En la primera serie su p95 con D1 agrupado superó al de PostgreSQL en 0,042 ms y en la segunda quedó 0,114 ms por debajo. No se da por aprobado el criterio de guardado.

El [ensayo de reconexión](../../experiments/cloudflare/scale/queue-reconnect.test.mjs) verificó las tres peticiones de cada ciclo, los 10.000 identificadores del historial, diez altas aplicadas y la cola final vacía. Las 600 reconexiones representan 6.000 altas distribuidas entre las tres variantes y las dos series. No hubo rechazos, revisiones ni reintentos en la medición. Cada base terminó con 101.000 movimientos y 10.000 pagos, con una variación exacta del saldo de −459,00. Se cotejaron por páginas las dos bases D1 y las tres copias SQLite contra PostgreSQL, incluidos los identificadores, importes, estados, cuentas, fechas, descripciones y claves de los movimientos, y las fechas e importes de los pagos. Se excluyeron las marcas horarias internas de cada motor. La segunda serie comprobó además 1.000 recibos por base D1 para el usuario y espacio correctos.

## Carga y coste

El [código de escritura del Worker local](../../experiments/cloudflare/write.mjs) acepta `batchMovements`, desactivado por defecto. En una petición formada solo por altas independientes de gastos, ingresos o transferencias sin obligación ni suscripción, ejecuta bloques de hasta diez altas con cuatro sentencias por alta. El cliente mantiene sus tres peticiones HTTP. La reducción se produce entre el Worker y D1.

| Solo envío de la cola, por 100 reconexiones | D1 anterior | D1 agrupado |
|---|---:|---:|
| Llamadas a D1 | 2.000 | 100 |
| Sentencias | 4.000 | 4.000 |
| Filas leídas | 13.000 | 15.000 |
| Filas escritas | 15.000 | 15.000 |
| Bytes enviados / recibidos | 350.300 / 748.800 | 350.300 / 748.800 |

Se eliminó el 95 % de las llamadas internas a cambio de dos lecturas adicionales por alta, un 15,38 % más. Para 100.000 altas mensuales en lotes equivalentes, solo la escritura y sus comprobaciones representarían 1,5 millones de lecturas y 1,5 millones de escrituras. El laboratorio tuvo un coste adicional de US$0. La proyección no incluye descargas, conciliaciones, reservas, peticiones y CPU reales, almacenamiento, archivos, copias ni impuestos. El [modelo de coste](informe.md) requiere esos datos para confirmar el objetivo de US$5 mensuales.

## Confirmación de un solo gasto

El [perfil por cliente](../../experiments/cloudflare/scale/confirmation-latency.test.mjs) completó 1.200 confirmaciones entre las dos series. La primera se ejecutó antes de extraer la preparación común de sentencias y la segunda después. En ambos casos se utilizó el [formato compacto](confirmacion-agrupada.md). El agrupamiento de altas pendientes no interviene en la confirmación individual.

| Serie | Cliente | Motor | Guardado local | Confirmación completa |
|---|---|---|---:|---:|
| 1 | SQLite en Node | PostgreSQL | 0,165 / 0,216 | 6,393 / 9,168 |
| 1 | SQLite en Node | D1 | 0,164 / 0,284 | 9,093 / 10,616 |
| 1 | Chrome | PostgreSQL | 0,400 / 0,700 | 7,550 / 8,500 |
| 1 | Chrome | D1 | 0,400 / 0,700 | 9,900 / 12,300 |
| 1 | Edge | PostgreSQL | 0,400 / 0,600 | 7,500 / 8,800 |
| 1 | Edge | D1 | 0,400 / 0,600 | 10,200 / 12,900 |
| 2 | SQLite en Node | PostgreSQL | 0,158 / 0,249 | 6,319 / 8,507 |
| 2 | SQLite en Node | D1 | 0,159 / 0,231 | 9,021 / 12,991 |
| 2 | Chrome | PostgreSQL | 0,400 / 0,600 | 7,500 / 9,000 |
| 2 | Chrome | D1 | 0,400 / 0,600 | 9,800 / 12,700 |
| 2 | Edge | PostgreSQL | 0,400 / 0,600 | 7,450 / 8,600 |
| 2 | Edge | D1 | 0,400 / 0,600 | 10,100 / 12,500 |

Cada motor recibió 300 gastos por serie. Se comprobaron los recibos, la cola vacía y el saldo tras cada conjunto de 100, con una reducción exacta de 149,50 por cliente. Los 100.300 movimientos y los 10.000 pagos finales coincidieron en los campos cotejados con PostgreSQL. Las dos series quedaron lejos de la reducción mínima del 30 % para la confirmación individual.

### Desglose de la segunda serie

| Cliente | Motor | Antes del envío | Hasta respuesta | Servicio | De ello, espera BD | Decodificación | Aplicación local |
|---|---|---:|---:|---:|---:|---:|---:|
| SQLite en Node | PostgreSQL | 0,170 / 0,339 | 5,303 / 7,279 | 4,659 / 6,421 | 4,547 / 6,279 | 0,106 / 0,172 | 0,692 / 1,092 |
| SQLite en Node | D1 | 0,173 / 0,232 | 7,951 / 11,665 | 6,000 / 10,000 | 5,000 / 6,000 | 0,124 / 0,153 | 0,728 / 1,022 |
| Chrome | PostgreSQL | 0,600 / 1,000 | 6,300 / 7,300 | 4,766 / 5,598 | 4,636 / 5,472 | 0,100 / 0,200 | 0,400 / 0,700 |
| Chrome | D1 | 0,500 / 0,900 | 8,650 / 11,300 | 6,000 / 8,000 | 5,000 / 7,000 | 0,100 / 0,300 | 0,500 / 0,700 |
| Edge | PostgreSQL | 0,550 / 0,900 | 6,300 / 7,200 | 4,755 / 5,271 | 4,608 / 5,132 | 0,100 / 0,200 | 0,500 / 0,700 |
| Edge | D1 | 0,600 / 1,000 | 8,800 / 11,000 | 6,000 / 8,000 | 5,000 / 7,000 | 0,100 / 0,200 | 0,500 / 0,700 |

- «Hasta respuesta» incluye el tiempo de servicio. «Servicio» incluye validación, ejecución del adaptador y espera de la base hasta preparar la respuesta. «Espera BD» mide el tiempo alrededor de las llamadas al motor, incluido el traslado de resultados. Los intervalos se solapan y los percentiles se calculan independientemente.
- En D1 la mediana fue de 5 ms dentro de la llamada a la base y 1 ms en la verificación sintética de identidad. La mediana de las duraciones SQL comunicadas por Miniflare fue de 1 ms. La resolución del reloj del Worker es de milisegundos. Estos datos no miden CPU facturable. El adaptador PostgreSQL ejecuta las dos operaciones en el mismo servicio local.
- El tiempo restante hasta la respuesta incluye preparación, serialización, HTTP local y trabajo del entorno. La aplicación local incluye el cierre de la cola. En D1 su mediana fue inferior a 1 ms en los tres clientes. La instrumentación `profile` se activa explícitamente en la prueba y solo añade tiempos en respuestas correctas de `push_and_pull`. Se comprobaron las [cabeceras sin identificadores, importes ni credenciales](../../experiments/cloudflare/phase-b/confirmation-timing.test.mjs).
- Se usaron Node 26.12.1, Chrome 159.0.8154.113 y Edge 159.0.4402.78. El [adaptador de navegador](../../experiments/cloudflare/scale/timed-browser.mjs) usa la cola IndexedDB de la copia web en contextos aislados, un envío de laboratorio al mismo origen y una página sintética. En la segunda serie, el p95 hasta dos cuadros de animación del indicador de prueba estuvo entre 35,8 y 36,0 ms. Falta medir el renderizado de la interfaz completa. SQLite en Node ejecuta el motor móvil sin emular un teléfono.

## Fallos y aislamiento

Las [pruebas de escritura](../../experiments/cloudflare/write.test.mjs) cubren la pérdida de respuesta después de confirmar, reintentos simultáneos de dos clientes, otro usuario con los mismos identificadores de operación, cambios de importe, claves duplicadas, referencias de otro espacio, fallo de un recibo y retirada del permiso entre bloques.

Un error de restricción revierte el bloque y permite resolver cada operación en orden por la vía habitual. Un fallo de resultado incierto se devuelve al cliente para reintentar con las mismas claves. Los bloques anteriores pueden estar confirmados. Al interrumpir el segundo bloque de doce altas en total, diez se reconocieron por sus recibos y solo se escribieron las dos restantes al recuperar el acceso. Los grupos atómicos, ediciones, operaciones mixtas y altas vinculadas de una cola conservan su tratamiento previo.

## Verificación y límites

Pasaron 108 pruebas del laboratorio A, 35 de B, las 66 pruebas del motor sin conexión con PostgreSQL, la comprobación de presupuestos y las de movimientos, panel y catálogos. Se probaron la autenticación con GoTrue y buzón local y la restauración de dos espacios con quince tablas y archivos. Cinco pruebas adicionales cubrieron historial, colas en Chrome y Edge y una base PostgreSQL 16 aislada. En esta última se volvieron a obtener los mismos ID vigentes y se redujeron de 100.199 a 202 las llamadas a la función de membresía de la prueba de lectura. Los tiempos de las tablas anteriores corresponden a PGlite y Miniflare.

Pasaron TypeScript y `git diff --check`. ESLint informó de 34 errores por la definición ausente de `import/first` y 420 advertencias, igual que en la [verificación anterior](confirmacion-agrupada.md). Ninguno de los archivos del laboratorio apareció en ese informe.

Seguir con la [prueba física](../OFFLINE_DEVICE_TEST.md) cuando haya teléfonos disponibles. Registrar por separado el tiempo hasta ver un movimiento, la confirmación y la vuelta al primer plano en la misma versión, con redes comparables y datos ficticios. Repetir 100 veces por flujo. Comprobar el cifrado del binario y la recuperación de la cola tras cierre forzado y cambio de red. El criterio del 30 % sin deterioro del guardado ni de los errores sigue abierto. No se usaron datos reales, no se midió el consumo de memoria de Supabase en producción y no se desplegó nada.

## Reproducción

Seguir los [requisitos locales del laboratorio](../../experiments/cloudflare/README.md). En PowerShell, desde la raíz y sin credenciales, ejecutar los ensayos de latencia de uno en uno, antes de otras verificaciones. Docker local requiere las imágenes de prueba en caché.

```powershell
$env:CI = '1'
$env:EXPO_NO_DOTENV = '1'
$env:EXPO_PUBLIC_SUPABASE_URL = ''
$env:EXPO_PUBLIC_SUPABASE_ANON_KEY = ''
node --test --test-concurrency=1 experiments/cloudflare/write.test.mjs experiments/cloudflare/phase-b/confirmation-timing.test.mjs
1..2 | ForEach-Object { node --test experiments/cloudflare/scale/confirmation-latency.test.mjs }
1..2 | ForEach-Object { node --test experiments/cloudflare/scale/queue-reconnect.test.mjs }
npm.cmd run verify --prefix experiments/cloudflare
npm.cmd run test:b --prefix experiments/cloudflare
node --test --test-concurrency=1 experiments/cloudflare/scale/reconciliation-postgres.test.mjs experiments/cloudflare/scale/history-versions.test.mjs experiments/cloudflare/scale/browser-queue.test.mjs
npm.cmd run typecheck
npm.cmd run lint
git diff --check
```
