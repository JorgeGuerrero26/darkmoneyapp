# Ediciones y bajas de pagos sin reenviar todo el historial

1 de enero de 2027 · [Plan de la fase B](../PLAN-CLOUDFLARE.md) · Laboratorio con datos ficticios.

**Mantener PostgreSQL como único escritor.** Tras editar o borrar un pago, el cliente recibió más de un 96 % menos de bytes con cualquiera de los dos motores. El p95 de confirmación de movimientos fue de 12,979 ms con PostgreSQL y 13,039 ms con D1. D1 no alcanzó el objetivo de reducirlo un 30 % frente a PostgreSQL sin empeorar el guardado local ni los errores. Probar el protocolo parcial de PostgreSQL en dispositivos con datos sintéticos antes de decidir una adopción.

El [ensayo posterior de conciliación](conciliacion-periodica.md) mide por separado el vencimiento de los cinco minutos con 100.000 movimientos y 10.000 pagos. Conserva la caducidad y el control de permisos.

## Contrato de la prueba

- [D1](../../experiments/cloudflare/schema.mjs) y el [control PostgreSQL](../../experiments/cloudflare/phase-b/payment-deltas.sql) conservan por miembro y espacio las 16 modificaciones de pagos más recientes. Cada entrada contiene la marca anterior y el ID, sin duplicar importes, notas o fechas. Elegimos 16 para limitar el tamaño y el trabajo por respuesta. No es un límite de Cloudflare. El SQL de PostgreSQL está en el laboratorio y solo se carga en PGlite. No se añadió ninguna migración de Supabase.
- Si la marca sigue vigente no se envían pagos. Si está entre las últimas 16, el servidor obtiene los IDs distintos posteriores a ella y devuelve el estado actual de cada pago visible o su baja. La consulta se hace con los permisos del usuario y en la misma lectura que la versión, incluso al devolver un recibo anterior. La [lectura D1](../../experiments/cloudflare/read.mjs) incluye todo en un lote. El servidor PostgreSQL ejecuta escritura y lectura consecutivas dentro de una misma petición HTTP.
- Si se retira la membresía se rechaza la lectura. Al recuperar el acceso, trasladar un pago, perder la marca, superar las 16 modificaciones o vencer los cinco minutos se cotejan los IDs vigentes. También se conserva la ruta anterior para clientes sin la opción, paginación pendiente y peticiones con límite menor de 16. Ningún ID de una baja se utiliza para consultar otro espacio.
- El [cliente SQLite](../../lib/offline/payment-changes.ts) valida la versión de origen, el espacio, los padres, los importes al céntimo y que cada ID tenga exactamente un resultado. Comprueba la marca una vez más al abrir la transacción exclusiva. Si la copia cambió o hay envíos pendientes vuelve a la lectura ordinaria. Las altas, ediciones y bajas se confirman con la nueva versión en una sola transacción. Las respuestas parciales no avanzan el cursor del último cotejo ni prolongan su vigencia.

## Lectura con 10.000 pagos

[Ensayo](../../experiments/cloudflare/scale/worker-history.test.mjs) en Node, SQLite en memoria, PGlite y Miniflare, con HTTP local y datos sintéticos. Por protocolo y motor se midieron 100 sincronizaciones por escenario alternando el orden entre motores. Se usó el [control con versiones](versiones-worker.md) y se repitió la variante parcial final con bases nuevas después de corregir las consultas. La modificación administrativa de la base y las comprobaciones posteriores quedan fuera del cronómetro. Cada celda muestra mediana / p95 en ms.

|Escenario|PostgreSQL anterior|D1 anterior|PostgreSQL parcial|D1 parcial|
|---|---:|---:|---:|---:|
|Sin cambios|4,585 / 11,243|8,011 / 13,276|4,387 / 5,650|8,029 / 10,420|
|Editar|173,934 / 211,407|21,544 / 33,404|4,663 / 6,037|7,742 / 9,708|
|Borrar|172,050 / 187,464|20,922 / 27,188|4,374 / 7,032|7,750 / 11,736|
|Caducar la marca|179,133 / 209,135|27,308 / 34,834|179,139 / 217,536|26,094 / 44,521|
|Denegar acceso|2,727 / 3,804|6,745 / 8,381|2,562 / 4,323|6,402 / 10,819|

La lectura de ediciones bajó un 97,1 % en el p95 de PostgreSQL y un 70,9 % en D1. En bajas las mejoras fueron del 96,2 % y del 56,8 %. Con el mismo protocolo parcial, PostgreSQL fue más rápido en estos dos flujos. Al vencer la marca se conservó el cotejo ordinario y el p95 aumentó un 4,0 % en PostgreSQL y un 27,8 % en D1. La medición del vencimiento incluye la conciliación periódica de las demás tablas. Las series separadas no permiten aislar la causa de la variación.

|100 sincronizaciones|Motor|Bytes anteriores|Bytes con cambios parciales|Reducción|Filas leídas en D1|
|---|---|---:|---:|---:|---:|
|Editar|PostgreSQL|5.089.494|197.068|96,1 %|—|
|Editar|D1|5.086.100|194.000|96,2 %|1.004.700 → 11.900|
|Borrar|PostgreSQL|5.049.865|172.045|96,6 %|—|
|Borrar|D1|5.046.819|169.388|96,6 %|999.550 → 11.800|

En el control cada motor devolvió 1.000.000 de identificadores al editar y 994.950 al borrar. La variante parcial evitó esas listas en las 200 sincronizaciones de cada motor. Cada respuesta incluyó el ID modificado y sus datos o el ID de baja. D1 redujo las filas leídas un 98,8 % en ambos casos. Sin cambios leyó 4.000 filas frente a 3.700 en el control, por 100 lecturas. Cada una de las 100 caducidades por motor sí exigió los 9.900 identificadores vigentes.

Se editó cien veces el importe de un pago con incrementos de siete céntimos sin cambiar manualmente la fecha de revisión. Pasó de 19,29 a 26,29. Se eliminaron cien pagos distintos y se comprobaron las claves, los recuentos y las sumas en céntimos de los 9.900 restantes. Se simularon cien vencimientos avanzando cinco minutos por vuelta en el cliente. Cada uno incluyó el cotejo periódico de las demás tablas. En la prueba de revocación se exigió HTTP 403 y cero filas recibidas. Al recuperar el acceso se comprobó que el cliente viera el cambio efectuado durante la revocación, de 26,29 a 26,36. No se mide borrado remoto de datos ya guardados sin conexión.

### Trabajo de la base

La primera variante parcial redujo los bytes pero mantuvo el p95 de edición de PostgreSQL en 202,987 ms y el de baja en 195,140 ms. `EXPLAIN ANALYZE` después de una carga sin estadísticas actualizadas mostró que se materializaban los 10.000 pagos de la suscripción y se comprobaba el padre 10.000 veces. Con estadísticas recientes se usaba la clave primaria. La consulta final usa `LEFT JOIN LATERAL` por ID con límite de una fila y conserva los permisos de lectura. La [prueba del plan](../../experiments/cloudflare/phase-b/payment-deltas.test.mjs) exige una búsqueda por clave primaria para una edición tanto antes como después de `ANALYZE`.

En D1 se calculó una sola vez la posición inicial en el registro de cambios. Las lecturas de las 100 ediciones pasaron de 34.300 en la primera variante parcial a 11.900 en la final. En los borrados pasaron de 34.200 a 11.800. Estas comparaciones corresponden al entorno local y no miden la RAM alojada en Supabase.

## Confirmación de movimientos

La [prueba con 100.000 movimientos y 10.000 pagos](../../experiments/cloudflare/scale/worker-ledger.test.mjs) compara las dos opciones en serie con 100 altas de 1,23 por motor y variante. Se alternó el orden de los motores en cada vuelta. La carga inicial, la reserva de IDs, la lectura de preparación y la comparación final quedaron fuera del cronómetro. La edición de siete céntimos y la baja coincidieron en la vuelta 51. Se mantuvo una sola petición HTTP por confirmación, incluso en esa vuelta.

|Motor|Protocolo|Guardado local, mediana / p95 (ms)|Confirmación, mediana / p95 (ms)|IDs en la lista completa|Bytes recibidos|
|---|---|---:|---:|---:|---:|
|PostgreSQL|Versiones|0,216 / 0,320|9,953 / 15,743|9.999|351.032|
|D1|Versiones|0,221 / 0,337|10,420 / 12,687|9.999|345.271|
|PostgreSQL|Cambios parciales|0,209 / 0,323|7,498 / 12,979|0|302.422|
|D1|Cambios parciales|0,212 / 0,349|10,655 / 13,039|0|296.355|

Los dos motores omitieron el historial en 99 confirmaciones y devolvieron un pago actualizado y una baja en la otra. La comparación final por páginas verificó 100.100 movimientos y 9.999 pagos en ambos servidores y ambas copias locales. Se cotejaron los IDs, espacios, cuentas, fechas, tipos, estados, importes, descripciones y claves de los movimientos. En los pagos se compararon ID, suscripción e importe esperado. Se intentó guardar dos veces la misma clave local. Cada vuelta aplicó un único movimiento y dejó vacía la cola. El saldo bajó exactamente 123,00 por copia, sin duplicados, pérdidas inesperadas, errores, reintentos, rechazos ni revisiones en estas series.

En D1, las lecturas bajaron de 26.002 a 15.776 (−39,3 %), los bytes enviados subieron de 173.379 a 175.775 y las sentencias de 2.000 a 2.100. Se mantuvieron 100 llamadas a la base y 1.500 filas escritas. El p95 de confirmación de D1 subió 0,352 ms frente a su control anterior y quedó 0,060 ms por encima del nuevo control PostgreSQL. El p95 de guardado del cliente de D1 fue 0,026 ms mayor que el del cliente de PostgreSQL. El guardado usa el mismo SQLite y se mide antes de la red.

## Coste y privacidad

El [ensayo de almacenamiento](../../experiments/cloudflare/scale/payment-storage.test.mjs) editó un pago con ID 10000 en un espacio de uno a siete miembros. En ambos protocolos, Miniflare registró 4, 5, 6, 7, 8, 9 y 10 filas escritas por edición respectivamente. El JSON de las 16 entradas ocupó 1.393 bytes por miembro y 9.751 bytes para siete, frente a 14 bytes en total con listas vacías. Son bytes del campo JSON. El tamaño en disco incluye además filas, páginas e índices. Se comprobó la eliminación de las marcas al retirar las membresías.

El laboratorio tuvo un coste adicional de US$0. El [presupuesto objetivo de US$5 mensuales](informe.md#presupuesto-mensual) aún depende del volumen de cambios, de los miembros por espacio y de las mediciones de CPU y almacenamiento fuera del simulador. No se contrató ningún servicio ni se desplegaron cambios o trasladaron datos reales. La opción `historyDeltas` sigue limitada al laboratorio. Para volver al protocolo anterior se omite en los adaptadores locales.

## Pruebas complementarias

- [D1](../../experiments/cloudflare/history-versions.test.mjs) y [PostgreSQL](../../experiments/cloudflare/phase-b/payment-deltas.test.mjs) verificaron el último estado de un ID editado 16 veces, el retorno al protocolo completo al superar el límite, traslados, revocación, compatibilidad anterior y reversión de transacciones. Se comprobó la separación de usuarios y espacios y que un miembro no puede escribir el registro de versiones de PostgreSQL.
- [Recuperación sin conexión](../../experiments/cloudflare/phase-b/attached.test.mjs). Ocho variantes de respuesta inválida conservaron los pagos y la marca previa. Un error provocado al borrar después de editar revirtió ambas operaciones. El siguiente envío confirmó la edición y la baja. Se probó el vencimiento original y la invalidación durante una petición. Con SQLite en archivo temporal y WAL, la reapertura sin red conservó los importes anteriores. Al reconectar tras 16 cambios llegaron la última edición y la baja. Tras otros 17 cambios se cotejó la lista completa.
- Pasaron 95 pruebas del laboratorio A, 26 de B, la prueba de presupuesto, 66 casos de sincronización con PostgreSQL, importes de catálogos, movimientos y las comprobaciones de cuentas, panel y paridad. Pasaron también cuatro pruebas adicionales de la cola de Chrome y Edge y del historial PostgreSQL y SQLite. Cada navegador utilizó 100 altas de prueba con dos pestañas, cierre, reapertura y pérdida de confirmación. No se probó la interfaz web completa.
- Pasaron 2.030 pruebas de Jest en 265 suites. Se excluyeron cuatro archivos que pueden cargar capturas financieras locales. Se validaron TypeScript, `git diff --check`, tres paquetes compartidos y seis casos del exportador. ESLint sigue registrando 34 errores por ausencia de la regla `import/first` y 420 advertencias.
- Se exportaron localmente los paquetes Hermes de iOS y Android. Contienen `push_batch`, `pull_changes` y `sync_live_ids`. No contienen `push_and_pull`, `lab_pull_payment_changes`, `pull_changes_with_history`, `pull_changes_delta` ni `sync_live_ids_since`. No se detectaron teléfonos conectados. Siguen pendientes la [prueba física](../OFFLINE_DEVICE_TEST.md), la verificación del cifrado en los binarios reales y las mediciones de rendimiento y memoria en condiciones equivalentes.

## Reproducción

Desde la raíz con las [dependencias de laboratorio](../../experiments/cloudflare/README.md) instaladas y una terminal temporal sin credenciales. Medir las series en secuencia, sin ejecutar otras pruebas a la vez. El primer comando incluye ambas variantes. Para repetir solo la optimizada añadir el patrón `--test-name-pattern="partial payments"` antes de la ruta del primer archivo.

```powershell
$env:CI = '1'
$env:EXPO_NO_DOTENV = '1'
$env:EXPO_PUBLIC_SUPABASE_URL = ''
$env:EXPO_PUBLIC_SUPABASE_ANON_KEY = ''
node --test experiments/cloudflare/scale/worker-history.test.mjs
node --test --test-name-pattern="100 versioned|100 partial" experiments/cloudflare/scale/worker-ledger.test.mjs
node --test experiments/cloudflare/scale/payment-storage.test.mjs
node --test --test-concurrency=1 experiments/cloudflare/history-versions.test.mjs experiments/cloudflare/phase-b/payment-deltas.test.mjs experiments/cloudflare/phase-b/attached.test.mjs
node --test --test-concurrency=1 experiments/cloudflare/scale/history-versions.test.mjs experiments/cloudflare/scale/browser-queue.test.mjs
npm.cmd run verify --prefix experiments/cloudflare
# El comando B requiere Docker local, imágenes previamente descargadas y la copia web de pruebas.
npm.cmd run test:b --prefix experiments/cloudflare
node node_modules/jest/bin/jest.js --ci --maxWorkers=2 --testPathIgnorePatterns 'node_modules|real-data-parity|phase3-calculations'
node vendor/verify.mjs
npm.cmd run test:ota
node node_modules/expo/bin/cli export --platform android --platform ios --max-workers 1 --output-dir .tmp/pay01-export
npm.cmd run typecheck
npm.cmd run lint
git diff --check
```
