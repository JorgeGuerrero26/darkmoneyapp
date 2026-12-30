# B2 · Comparación del motor local y preparación de clientes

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

Se comprobaron las mismas 2.400 solicitudes por motor. Se reparten en 1.400 reservas de identificadores, 400 descargas de cambios, 400 consultas de ocurrencias, 100 comprobaciones de IDs y 100 envíos. Los cuerpos sumaron 631.761 bytes enviados y 11.112.438 recibidos para PG. D1 repitió los volúmenes y contadores de la primera prueba. Las reservas suponen el 58,3 % de solicitudes aquí porque cada vuelta incluye una base SQLite nueva. No extrapolar ese porcentaje a una sesión habitual. Antes de modificar la app, ensayar una sola reserva de varios bloques por espacio y comprobar ausencia de colisiones al reintentar desde dos dispositivos.

## Entrega y reversión

- DarkMoneyApp 1.3.0, compilación de JavaScript con Expo export para iOS y Android en 9b5586e0, rutas .tmp/b-ios y .tmp/b-android. Se omitieron dotenv y credenciales. Pasaron las cinco comprobaciones de test:ota y Jest, 263 suites y 2.009 pruebas. El lint mantiene 34 errores de import/first y 420 avisos. No se tocaron pestañas, gestos ni listas.
- DarkMoney web en copia separada de origin/main, rama codex/cloudflare-fase-b, compilación con tsc -b y Vite correcta. 16 comandos web cubren Google simulado, guardado, paridad, suscripciones, recibos, pagos divididos, IndexedDB, notificaciones, detección, recurrencia, presupuestos, catálogos, permisos, resultados de escritura, entrega y destino. Se corrigieron diferencias CRLF en la comparación de recibos y la configuración omitida del doble de Supabase para entrega. Ningún cambio en la copia de trabajo web del usuario.
- No se publicó OTA ni se generaron APK/IPA instalables. No se confirmó ninguna instalación. En un canal de pruebas autorizado conservar un manifiesto previo por runtime y su checksum, construir el candidato con 49842d84 y selector desactivado, probar inicio en frío y caliente, suspender y reabrir, verificar la cola antes y después y contrastar con el candidato anterior. Si falla un saldo, una lectura privada o una cola, detener difusión y volver a publicar el paquete previo compatible sin borrar SQLite. Un cambio nativo requiere devolver el binario de prueba y conservar la cola.
- Pendientes [prueba física](../OFFLINE_DEVICE_TEST.md) y [SQLCipher](../OFFLINE_ENCRYPTION.md) en cada dispositivo. Confirmar versión instalada, diagnóstico de cifrado, dos usuarios y dos teléfonos, Wi-Fi, datos móviles, pérdida de red a mitad de página, modo avión, terminación forzada y reapertura. Registrar también el control de deslizamiento si se modifican listas. Ningún resultado automatizado sustituye esas pruebas.
