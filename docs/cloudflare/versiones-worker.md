# Confirmación con versiones del historial en PostgreSQL y D1

1 de enero de 2027 · [Plan de la fase B](../PLAN-CLOUDFLARE.md) · Pruebas locales con datos ficticios.

**Mantener PostgreSQL como único escritor.** La [comparación anterior](confirmacion-worker.md) usaba la lista completa de pagos en ambos servicios. Con las versiones activas en los dos, la ventaja del p95 de D1 se redujo al 25,8 % en la primera serie grande. Frente a 20,013 ms se requería un máximo de 14,009 ms. D1 tardó 14,856 ms. El guardado local también fue 0,025 ms más lento en ese cliente. En el caso pequeño ganó PostgreSQL. Aún no se demuestra el 30 % acordado sin empeorar el guardado y los errores.

El [ensayo posterior con cambios parciales](cambios-pagos.md) mide el caso que seguía devolviendo la lista de identificadores tras editar o eliminar pagos. Incluye la nueva comparación en ambos motores y la comprobación del plan de consulta de PostgreSQL.

## Qué cambió

- PostgreSQL utiliza las [funciones y disparadores del piloto anterior](historial-suscripciones.md). El control con historial completo usa `pull_changes_delta` y la variante con versiones usa `pull_changes_with_history`. No se añadió ninguna migración a Supabase.
- En el [esquema opcional del Worker](../../experiments/cloudflare/schema.mjs) cada miembro tiene una versión aleatoria de 32 bytes por espacio. El registro nace con la membresía y se elimina con ella. Una modificación de rol renueva la versión. Las altas y bajas de suscripciones y los cambios de pagos invalidan las marcas de los espacios afectados en la misma transacción, incluso en cascada. Los importes y las listas de pagos quedan fuera de las marcas.
- La [lectura D1](../../experiments/cloudflare/read.mjs) comprueba la membresía al leer y condiciona las dos consultas del historial a que la versión haya cambiado. La versión es solo una pista de caché. No concede acceso. Si faltan el cursor o una marca válida se cotejan los identificadores. Una página incompleta nunca acredita el historial completo.
- El [motor local](../../lib/offline/sync-engine.ts) admite la marca en la confirmación de un alta individual si ya tiene una copia hidratada, no hay otros envíos pendientes y no se está reintentando. Vuelve a comprobarla al recibir el resultado. Una modificación local, un reloj atrasado, el vencimiento a los cinco minutos, una respuesta incoherente o una reparación impiden omitir el cotejo. Las lecturas sin cambios no extienden el plazo. Solo el [transporte de laboratorio](../../experiments/cloudflare/phase-b/http-control.mjs) combina escritura y lectura.
- Al probar el traslado de un pago sin actualizar su fecha, la primera versión del disparador invalidó solo el destino. La [regresión](../../experiments/cloudflare/history-versions.test.mjs) exige que se invaliden ambos espacios, incluido el de origen. También comprueba una edición de 19,29 a 19,36 al cambiar de segundo, una reversión por error SQL, la retirada del permiso, el reingreso, el aislamiento entre miembros y el servidor anterior sin versiones.

## Confirmaciones con 100.000 movimientos y 10.000 pagos

[Ensayo por HTTP local](../../experiments/cloudflare/scale/worker-ledger.test.mjs) con 100 confirmaciones por motor y variante. Se alternó el orden de los motores en cada vuelta. Primero se ejecutó la variante con lista completa y después la de versiones en bases nuevas. Ambas excluyen la hidratación, las reservas iniciales y una lectura de preparación para verificar todos los IDs después de la paginación. Cliente Node con SQLite en memoria, PostgreSQL en PGlite y Worker en Miniflare. Un único viaje HTTP por confirmación. PostgreSQL encadena dos operaciones y D1 ejecuta un lote. Los tiempos son mediana / p95 en ms.

|Motor|Historial|Guardado local|Confirmación|IDs transmitidos|Bytes recibidos|
|---|---|---:|---:|---:|---:|
|PostgreSQL|Completo|0,255 / 0,612|204,416 / 285,960|999.950|5.198.387|
|D1|Completo|0,253 / 0,624|27,284 / 36,000|999.950|5.191.809|
|PostgreSQL|Con versiones|0,207 / 0,482|9,624 / 20,013|9.999|351.215|
|D1|Con versiones|0,223 / 0,507|10,764 / 14,856|9.999|345.271|

Con versiones, se omitió la lista en 99 de 100 vueltas. En la 51 se editó un pago en siete céntimos y se eliminó otro. Los dos clientes comprobaron ambos cambios en esa misma vuelta. Se repitió la clave de cada alta local y se verificaron la cola vacía y una única operación aplicada por vuelta, sin errores, rechazos, revisiones ni reintentos. En ambas variantes se conciliaron 100.100 movimientos por páginas y 9.999 pagos por ID, suscripción e importe esperado entre ambos servidores y las dos copias SQLite. El saldo de cada copia bajó exactamente 123,00.

El p95 de confirmación se redujo un 93,0 % en PostgreSQL y un 58,7 % en D1 frente al mismo motor con lista completa. La mediana con versiones fue menor en PostgreSQL. La duración local no permite estimar la latencia de Supabase alojado ni de Cloudflare en otra región.

Se repitió la variante con versiones en procesos nuevos. El guardado local dio 0,209 / 0,326 ms con PostgreSQL y 0,218 / 0,345 ms con D1. La confirmación dio 9,815 / 14,906 ms en PostgreSQL y 10,411 / 11,873 ms en D1. La ventaja de D1 en p95 fue del 20,3 %. Volvieron a coincidir las cuatro copias y los 99 aciertos por motor. D1 registró los mismos contadores de filas y de bytes.

## Consumo y coste

En las 100 confirmaciones de D1, las filas leídas pasaron de 1.075.150 a 26.002 (−97,6 %) y los bytes recibidos bajaron un 93,3 %. Las llamadas a D1 se mantuvieron en 100 y las filas escritas en 1.500. Las sentencias pasaron de 1.900 a 2.000 y los bytes enviados de 165.079 a 173.379. La edición y la baja de pagos se hicieron fuera del cronómetro y de esos contadores.

Una lectura aislada de la tabla de cuentas con el historial de 10.000 pagos pasó de 10.014 a 12 filas consultadas. La contrapartida se observa al editar un pago. Con uno a siete miembros, Miniflare registró respectivamente 4, 5, 6, 7, 8, 9 y 10 filas escritas, incluida la reparación de fecha. Cada miembro añadido supuso otra fila en esta prueba. Antes de extrapolar el [presupuesto objetivo de US$5 al mes](informe.md#presupuesto-mensual) conviene medir la distribución real de miembros y la frecuencia de cambios de pagos. El laboratorio costó US$0 adicionales. No hubo despliegues, compras ni acceso a datos financieros reales.

## Caso pequeño

[Medición de siete flujos](../../experiments/cloudflare/phase-b/performance.test.mjs) con 100 movimientos de partida y sin pagos. Se hicieron 100 repeticiones por flujo y motor. Cada servicio terminó con 200 movimientos, saldo 800,00, cero errores y cero reintentos. El p95 de confirmación con lista completa fue de 11,850 ms en PostgreSQL y 13,446 ms en D1. Con versiones, la confirmación de D1 fue un 17,4 % más lenta que la del control.

|Flujo con versiones|PostgreSQL, mediana / p95 (ms)|D1, mediana / p95 (ms)|
|---|---:|---:|
|Inicio en frío|38,534 / 50,025|33,377 / 47,507|
|Inicio en caliente|4,488 / 8,458|7,054 / 10,645|
|Panel|0,115 / 0,223|0,114 / 0,181|
|Historial|0,306 / 0,484|0,302 / 0,396|
|Guardado local|0,210 / 0,431|0,201 / 0,257|
|Confirmación|7,829 / 11,597|9,893 / 13,618|
|Regreso del segundo plano|4,139 / 5,804|6,827 / 9,836|

El guardado ocurre antes de la red y ambos clientes usan el mismo código. En los 100 ciclos pequeños, el historial vacío se pudo incluir en la primera lectura en frío. D1 pasó de 700 a 600 peticiones HTTP y de 800 a 700 llamadas a la base. Las filas leídas aumentaron de 52.798 a 53.798. No conviene extrapolar el ahorro del historial grande a cuentas sin pagos.

En una repetición del caso pequeño durante la verificación general, el p95 de confirmación con versiones fue de 15,331 ms en PostgreSQL y 15,746 ms en D1. Los p95 del guardado local fueron 0,528 y 0,452 ms respectivamente. No hubo errores ni reintentos. Esta serie comparte CPU con otras suites y se informa aparte.

## Ediciones, bajas y permisos

[Prueba de lectura con 10.000 pagos y sin movimientos](../../experiments/cloudflare/scale/worker-history.test.mjs). Cada fila incluye 100 sincronizaciones por motor, con orden alternado. Los cambios administrativos en las bases se realizan fuera del cronómetro. La edición no adelanta la fecha explícitamente. Tras las 100 bajas quedan 9.900 pagos. Se simula cada vencimiento avanzando cinco minutos el reloj del cliente. En este caso también se ejecuta la conciliación periódica de las demás tablas.

|Escenario|PostgreSQL, mediana / p95 (ms)|D1, mediana / p95 (ms)|
|---|---:|---:|
|Sin cambios|4,396 / 6,265|7,661 / 11,348|
|Editar un pago|172,503 / 212,519|20,691 / 25,763|
|Borrar un pago|170,619 / 233,334|20,619 / 36,890|
|Caducar la marca|175,760 / 198,651|26,500 / 32,626|
|Denegar acceso|2,501 / 3,370|6,168 / 8,293|

Ninguna lectura estable transmitió la lista. Cada cambio y vencimiento exigió el cotejo de los identificadores. Se comprobaron el importe editado al céntimo, la suma, el recuento, los IDs al finalizar cada bloque y la exclusión de otro espacio. La primera ejecución del ensayo se detuvo al comparar el prototipo del objeto de SQLite con el de un objeto JavaScript. Se pasó a comparar estrictamente ambos campos numéricos y se repitió la prueba completa.

Después de una revocación por servicio, los 100 intentos por motor devolvieron HTTP 403 y cero filas descargadas. Durante la revocación se cambió un pago de 26,29 a 26,36. Al recuperar el acceso, ambos clientes leyeron 26,36. Se comprueba el permiso de descarga. La eliminación de una copia sin conexión ya presente en un dispositivo queda fuera del ensayo.

## Verificación y decisión

- Los cambios de esquema del Worker (`a2be1e2c`) están limitados a Miniflare y se habilitan al crear un servidor de laboratorio con `historyVersions:true`. El cliente (`c1fb7883`) solo usa esta combinación cuando el transporte ofrece las dos capacidades. Para volver a la referencia basta con omitir la opción de versiones en el servidor y el transporte de prueba. Los ensayos de escala y el control HTTP compartido se encuentran en `c84414b8`.
- Pasaron las [pruebas de recuperación](../../experiments/cloudflare/phase-b/attached.test.mjs) con caducidad durante una petición, modificación local mientras llega la respuesta, versión equivocada, reloj atrasado, respuesta perdida y reenvío. El reintento recuperó el recibo y volvió a cotejar el historial sin duplicar el movimiento.
- Pasaron las 22 pruebas de la fase B, incluidas las sesiones de GoTrue, la restauración de una copia cifrada de dos espacios con 15 tablas y archivos, la importación repetida y el retorno a PostgreSQL con un teléfono simulado sin conexión. Se utilizaron imágenes locales en la red interna de Docker y se cerró el entorno al terminar.
- La verificación local pasó la prueba de presupuesto, 66 casos de sincronización con PostgreSQL, importes de catálogos, movimientos, las 14 entradas de cuentas, panel y paridad y los 94 casos del laboratorio A.
- Pasaron las 2.030 pruebas Jest en 265 suites con datos sintéticos, incluidas las 160 de las 13 suites de `lib/offline` que también se ejecutaron por separado. Se excluyeron cuatro archivos que pueden cargar capturas financieras privadas. También pasaron TypeScript, la comprobación de tres paquetes compartidos y seis pruebas del exportador. ESLint sigue registrando 34 errores por la regla ausente `import/first` y 420 advertencias.
- Se repitieron las [pruebas de historial en PostgreSQL y SQLite](../../experiments/cloudflare/scale/history-versions.test.mjs) y la [cola de Chrome y Edge](../../experiments/cloudflare/scale/browser-queue.test.mjs) con 100 altas por navegador, reapertura sin conexión, dos pestañas y pérdida de respuesta. Los cuatro casos pasaron. La prueba de navegador usa la cola de la copia web de laboratorio, fuera de la interfaz completa.
- Se exportaron localmente los paquetes Hermes para iOS y Android. Se comprobó que contienen `sync_live_ids`, `pull_changes` y `push_batch` y que no incluyen `pull_changes_with_history`, `pull_changes_delta`, `sync_live_ids_since` ni `push_and_pull`. No se detectaron teléfonos conectados. Siguen pendientes la instalación y la comprobación del cifrado en el dispositivo.
- No se cambió el escritor, ni se enviaron datos a Supabase o Cloudflare. Antes de plantear un cambio, priorizar la medición de PostgreSQL con versiones en la [prueba física](../OFFLINE_DEVICE_TEST.md). Evaluar las descargas completas que aún se repiten tras editar o borrar un pago, mantener la conciliación de seguridad y volver a medir con dispositivos, redes y carga equivalentes. Sigue pendiente medir la RAM real de Supabase. No hay evidencia aquí de que una migración resuelva la alerta del panel.

## Reproducción local

Usar una terminal temporal desde la raíz, con las [dependencias de laboratorio](../../experiments/cloudflare/README.md) instaladas, sin variables de producción. Las primeras cuatro mediciones se ejecutaron en serie sin otras suites simultáneas.

```powershell
$env:CI = '1'
$env:EXPO_NO_DOTENV = '1'
$env:EXPO_PUBLIC_SUPABASE_URL = ''
$env:EXPO_PUBLIC_SUPABASE_ANON_KEY = ''
node --test --test-name-pattern="attached changes|versioned attached" experiments/cloudflare/phase-b/performance.test.mjs
node --test experiments/cloudflare/scale/worker-ledger.test.mjs
node --test experiments/cloudflare/scale/worker-history.test.mjs
node --test --test-name-pattern="100 versioned" experiments/cloudflare/scale/worker-ledger.test.mjs
node --test experiments/cloudflare/history-versions.test.mjs
node --test experiments/cloudflare/phase-b/attached.test.mjs
node --test --test-concurrency=1 experiments/cloudflare/scale/history-versions.test.mjs experiments/cloudflare/scale/browser-queue.test.mjs
npm.cmd run verify --prefix experiments/cloudflare
# Requiere Docker local, imágenes ya descargadas y la copia web de pruebas.
npm.cmd run test:b --prefix experiments/cloudflare
node node_modules/jest/bin/jest.js --ci --runInBand --testPathPattern="lib/offline/__tests__/" --testPathIgnorePatterns 'node_modules|real-data-parity|phase3-calculations'
node node_modules/jest/bin/jest.js --ci --maxWorkers=2 --testPathIgnorePatterns 'node_modules|real-data-parity|phase3-calculations'
node vendor/verify.mjs
npm.cmd run test:ota
node node_modules/expo/bin/cli export --platform android --platform ios --max-workers 1 --output-dir .tmp/his02-export
npm.cmd run typecheck
npm.cmd run lint
git diff --check
```
