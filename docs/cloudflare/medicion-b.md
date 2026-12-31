# B2 · Comparación del motor local y preparación de clientes

## 31 de diciembre · Reservas agrupadas

**Decisión.** Mantener PostgreSQL como único escritor. Con las mismas reservas agrupadas en los dos motores, D1 tardó un 2,5 % más al iniciar y un 30,5 % más al confirmar en el p95. El criterio exige mejorar al menos un 30 % los flujos lentos sin empeorar guardado ni errores. Para confirmación el límite era 9,457 ms y D1 registró 17,637 ms. Cumplir las comprobaciones de integridad no basta para pasar a producción.

[Prueba de rendimiento](../../experiments/cloudflare/phase-b/performance.test.mjs) y [transporte de control](../../experiments/cloudflare/phase-b/http-control.mjs). Se ejecutó la suite B en serie el 31-12-2026 con Node 26.12.1, PGlite y Miniflare locales. Se usó el mismo motor de sincronización del móvil con SQLite y HTTP de bucle local en ambos lados. El control de 14 peticiones se ejecutó antes que el de una. Dentro de cada control se alternó el orden de ambos servicios. Hay 100 muestras por flujo, variante y motor. Las celdas indican mediana / p95 en milisegundos. El p95 es la observación 95 al ordenar de menor a mayor.

|Flujo|PG, 14 reservas|D1, 14 reservas|PG, un lote|D1, un lote|
|---|---:|---:|---:|---:|
|Primera sincronización|50,117 / 56,849|88,349 / 103,482|28,688 / 34,503|28,787 / 35,359|
|Sincronización en caliente|6,525 / 8,540|8,418 / 11,374|6,848 / 10,910|8,573 / 11,426|
|Panel local|0,142 / 0,203|0,133 / 0,192|0,133 / 0,212|0,129 / 0,183|
|Primera página local|0,236 / 0,293|0,226 / 0,295|0,223 / 0,356|0,217 / 0,344|
|Alta local con cola|0,199 / 0,266|0,196 / 0,296|0,185 / 0,309|0,183 / 0,253|
|Confirmación y sincronización|9,042 / 12,774|15,421 / 18,476|8,516 / 13,510|15,116 / 17,637|
|Reanudar sobre la misma SQLite|6,403 / 10,199|8,273 / 11,150|6,046 / 7,632|8,133 / 10,050|

**Efecto del lote.** En este ensayo el p95 de primera sincronización bajó un 39,3 % en PG y un 65,8 % en D1. Las solicitudes por motor pasaron de 2.400 a 1.100, un 54,2 % menos. Cada vuelta incluye una instalación vacía. Una sesión que ya dispone de identificadores no obtiene esa reducción. Las variaciones de guardado y de los tiempos inferiores a 1 ms exigen repetir con clientes instalados antes de atribuirlas al cambio.

|Contador D1 en 100 vueltas|Antes|Con lote|
|---|---:|---:|
|Solicitudes de reserva|1.400|100|
|Sentencias|11.700|10.400|
|Filas leídas|48.098|46.798|
|Filas escritas|2.900|2.900|
|Bytes enviados|623.300|591.600|
|Bytes recibidos|11.014.980|11.041.180|

**Integridad.** Cada nueva SQLite recibió 14 bloques de 200 identificadores distintos por tabla. Se comprobaron los saldos y el vaciado de la cola en cada vuelta. Los saldos finales fueron 800 unidades ficticias y se cotejaron los 200 movimientos remotos por ID, espacio, cuenta de origen, importe, tipo y estado. Cero diferencias, duplicados, pérdidas, reintentos o errores en las ejecuciones finales. El primer ensayo falló al comparar la representación de la semilla, 1 frente a 1.00. Se fijó la misma entrada decimal en ambos motores y se conservó la comparación exacta sin redondear resultados.

El [ensayo de reservas](../../experiments/cloudflare/reserve-id-blocks.test.mjs) añade concurrencia, clientes antiguos, respuesta perdida, permisos, caducidad y reversión del lote de D1 ante un error de rango. El [selector de cuentas](../../experiments/cloudflare/phase-b/clients.test.mjs) continúa rechazando escrituras, incluida esta ruta. Las pruebas de sincronización no incluyen el coste de la interfaz, Storage, las consultas opcionales del panel ni una conexión externa.

**Coste.** Gasto adicional del ensayo de 0 USD. [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) parte de 5 USD por mes y cuenta. El [consumo de D1](https://developers.cloudflare.com/d1/platform/pricing/) depende de filas y almacenamiento. Reducir las solicitudes de reserva no reduce las filas escritas en esta prueba. Sin tiempos de CPU facturados ni demanda mensual medida se conserva el [modelo de escenarios](informe.md#presupuesto-mensual), sin garantizar un tope de 5 USD.

## 31 de diciembre · Tiempo de confirmación por etapa

Se repitieron las tres pruebas de `node --test --test-concurrency=1 experiments/cloudflare/phase-b/performance.test.mjs` por separado del resto de la suite. Pasaron las tres. En las dos variantes HTTP, el [transporte local](../../experiments/cloudflare/phase-b/http-control.mjs) mide desde la preparación del cuerpo hasta la lectura y conversión de la respuesta. El ensayo comprueba que cada confirmación hace las tres llamadas de la tabla en serie y en el orden previsto. La diferencia hasta completar el ciclo incluye SQLite, el motor de sincronización y la propia medición.

Con reservas agrupadas, 100 muestras por servicio y etapa. Todos los tiempos están en milisegundos. Para calcular la diferencia media se resta PG de D1. Los percentiles de etapas distintas no se suman.

|Etapa|Media PG|Media D1|Diferencia media|p95 PG|p95 D1|
|---|---:|---:|---:|---:|---:|
|Enviar movimiento y recibir confirmación|2,235|5,998|+3,763|3,661|7,703|
|Descargar cambios|3,883|3,990|+0,107|6,546|5,638|
|Descargar historial de suscripciones|1,645|3,188|+1,543|2,712|3,996|
|Fuera del transporte|1,082|1,170|+0,088|1,266|1,440|
|Ciclo completo|8,845|14,346|+5,501|12,808|17,284|

**Lectura.** El envío representa el 68,4 % de la diferencia media y el historial de suscripciones el 28,0 %. Sin agrupar, el envío también fue la mayor diferencia media, con 6,130 ms en D1 y 2,127 ms en PostgreSQL. Las cifras incluyen el simulador y el adaptador HTTP. No aíslan la ejecución SQL ni permiten estimar el tiempo de red en un móvil.

**Repetibilidad.** El p95 de confirmación con lote fue un 34,9 % mayor en D1, frente al 30,5 % de la primera ejecución. El límite en esta repetición era 8,966 ms. El p95 de la primera sincronización cambió de orden entre motores, con 33,677 ms en PG y 32,370 ms en D1 en la repetición. El guardado local registró 0,233 ms en PG y 0,247 ms en D1. La variación entre corridas y el incumplimiento al confirmar desaconsejan pasar a C. Se repitieron las 1.100 solicitudes por motor, los saldos de 800 y la conciliación de los 200 movimientos, sin diferencias, pérdidas, duplicados, reintentos ni errores.

Para otro ensayo local conviene medir las operaciones internas de [escritura](../../experiments/cloudflare/write.mjs) antes de cambiar su orden. Cualquier agrupación de consultas debe preservar permisos, deduplicación, revisión de conflictos y reversión atómica. El historial de suscripciones debe seguir incluyendo cambios y eliminaciones procedentes de otros dispositivos.

## 30 de diciembre · Referencia inicial

30-12-2026. Windows, Node 26.12.1, Miniflare 5.20261217.1 y PGlite. [Prueba repetible](../../experiments/cloudflare/phase-b/performance.test.mjs) con el mismo SyncEngine, dos copias SQLite separadas, cien movimientos iniciales y un alta por vuelta. Se alterna el orden entre adaptadores. Cien muestras por flujo y servicio. Cada celda indica mediana y p95 en milisegundos, p95 por rango 95. La prueba se ejecutó sola. Se excluyen arranque del simulador y descarga de dependencias.

|Flujo|PostgreSQL|D1|
|---|---:|---:|
|Primera sincronización en SQLite nueva|63,669 / 92,901|113,577 / 152,785|
|Sincronización en caliente|5,763 / 15,026|9,358 / 14,012|
|Panel, cálculo local de saldos|0,134 / 0,235|0,135 / 0,241|
|Movimientos, primera página local|0,214 / 0,415|0,220 / 0,426|
|Alta en SQLite con cola|0,184 / 0,345|0,193 / 0,342|
|Confirmación y sincronización|7,537 / 17,232|16,087 / 24,387|
|Reanudar el motor sobre la misma SQLite|5,319 / 16,579|8,876 / 14,110|

**Resultado insuficiente para cambiar.** En el ensayo no se alcanzó el 30 % de mejora acordado en los flujos lentos. Cero errores y reintentos registrados. Saldo final idéntico y colas vacías. El proceso D1 recibió 2.400 peticiones, 11.700 sentencias, 48.098 lecturas y 2.900 escrituras de filas. Los cuerpos de solicitud sumaron 623.300 bytes y las respuestas 11.014.980. El ensayo incluye reservas de IDs en cada arranque. Medir su agrupación por espacio antes de optimizar otros pasos.

PGlite comunica directamente dentro del proceso y D1 atraviesa HTTP local. El tiempo de dibujo, cambio de red, CPU facturada y reanudación nativa no se deducen de estos resultados. Repetir en ambos servicios con la misma región, conexión, binario y carga al autorizar pruebas remotas. No usar esta prueba para aprobar producción.

## Segundo control con HTTP en ambos motores

Para reducir el efecto de comparar PG dentro del proceso con D1 por HTTP, se repitieron las 100 vueltas usando [el mismo transporte HTTP](../../experiments/cloudflare/phase-b/http-control.mjs) con fetch, credencial ficticia, puertos efímeros de 127.0.0.1 y la misma secuencia de trabajo. Los dos adaptadores ejecutan sus propias reglas. El servidor de PostgreSQL sigue siendo PGlite con un manejador HTTP de prueba. No se midieron PostgREST, una red externa ni la autenticación real. Datos de la ejecución en serie de test:b. Mediana y p95 en ms.

|Flujo|PostgreSQL|D1|
|---|---:|---:|
|Primera sincronización|96,564 / 164,494|154,183 / 217,473|
|Sincronización en caliente|9,217 / 17,428|12,869 / 19,092|
|Panel, cálculo local|0,160 / 0,361|0,175 / 0,281|
|Movimientos, primera página|0,267 / 0,574|0,279 / 0,500|
|Alta en SQLite con cola|0,237 / 0,571|0,265 / 0,443|
|Confirmación y sincronización|13,016 / 25,311|21,731 / 34,558|
|Reanudar sobre la misma SQLite|9,059 / 17,930|12,425 / 19,577|

Ambos completaron el ensayo sin errores ni reintentos, con el mismo saldo y sin operaciones pendientes. El p95 de D1 fue un 32,2 % mayor en la primera sincronización y un 36,5 % mayor en confirmación. Los límites para cumplir la reducción del 30 % habrían sido 115,146 y 17,718 ms, respectivamente. Los tiempos locales inferiores a 1 ms varían entre pasadas. La repetición del control original dentro de esta misma ejecución dio 0,354 y 0,510 ms de p95 para el alta local y 24,640 y 29,605 ms para confirmar, primero PostgreSQL y luego D1. No se puede garantizar la ausencia de regresiones en el dispositivo.

Se comprobaron las mismas 2.400 solicitudes por motor. Se reparten en 1.400 reservas de identificadores, 400 descargas de cambios, 400 consultas de ocurrencias, 100 comprobaciones de IDs y 100 envíos. Los cuerpos sumaron 631.761 bytes enviados y 11.112.438 recibidos para PG. D1 repitió los volúmenes y contadores de la primera prueba. Las reservas suponen el 58,3 % de solicitudes aquí porque cada vuelta incluye una base SQLite nueva. No extrapolar ese porcentaje a una sesión habitual. El ensayo del 31 de diciembre al inicio de este documento cubre el lote y las reservas concurrentes.

## Entrega y reversión

- DarkMoneyApp 1.3.0, compilación de JavaScript con Expo export para iOS y Android en 9b5586e0, rutas .tmp/b-ios y .tmp/b-android. Se omitieron dotenv y credenciales. Pasaron las cinco comprobaciones de test:ota y Jest, 263 suites y 2.009 pruebas. El lint mantiene 34 errores de import/first y 420 avisos. No se tocaron pestañas, gestos ni listas.
- DarkMoney web en copia separada de origin/main, rama codex/cloudflare-fase-b, compilación con tsc -b y Vite correcta. 16 comandos web cubren Google simulado, guardado, paridad, suscripciones, recibos, pagos divididos, IndexedDB, notificaciones, detección, recurrencia, presupuestos, catálogos, permisos, resultados de escritura, entrega y destino. Se corrigieron diferencias CRLF en la comparación de recibos y la configuración omitida del doble de Supabase para entrega. Ningún cambio en la copia de trabajo web del usuario.
- No se publicó OTA ni se generaron APK/IPA instalables. No se confirmó ninguna instalación. En un canal de pruebas autorizado conservar un manifiesto previo por runtime y su checksum, construir el candidato con 49842d84 y selector desactivado, probar inicio en frío y caliente, suspender y reabrir, verificar la cola antes y después y contrastar con el candidato anterior. Si falla un saldo, una lectura privada o una cola, detener difusión y volver a publicar el paquete previo compatible sin borrar SQLite. Un cambio nativo requiere devolver el binario de prueba y conservar la cola.
- Pendientes [prueba física](../OFFLINE_DEVICE_TEST.md) y [SQLCipher](../OFFLINE_ENCRYPTION.md) en cada dispositivo. Confirmar versión instalada, diagnóstico de cifrado, dos usuarios y dos teléfonos, Wi-Fi, datos móviles, pérdida de red a mitad de página, modo avión, terminación forzada y reapertura. Registrar también el control de deslizamiento si se modifican listas. Ningún resultado automatizado sustituye esas pruebas.
