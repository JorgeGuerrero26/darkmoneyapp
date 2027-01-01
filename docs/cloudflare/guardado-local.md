# Guardado sin conexión y siete sesiones de PostgreSQL

1 de enero de 2027 · Fase B · Pruebas locales con datos ficticios.

**Decisión.** Conservar la mejora de SQLite en la rama y mantener desactivado el piloto de lectura de Supabase. No cambiar el destino de escritura. Falta comparar ambos servicios en dispositivos y redes equivalentes. No se desplegó, contrató ni transfirió información real. El coste adicional fue US$0 y se mantiene el [presupuesto de referencia](informe.md#presupuesto-mensual).

## Guardado y reapertura de SQLite

El [ensayo de guardado](../../experiments/cloudflare/scale/local-save.test.mjs) mide la transacción local con Node SQLite en un archivo temporal. Usa WAL y `synchronous=normal`, como el adaptador móvil. No incluye interfaz, cifrado SQLCipher, puente de Expo, refresco de pantalla ni red. A diferencia de la [medición anterior](historial-suscripciones.md), esta prueba acumula operaciones sin confirmar y cierra y reabre el archivo.

Cada celda muestra mediana / p95 en ms. Se ejecutaron cinco bloques consecutivos de 100 operaciones por flujo y tamaño antes (`a9688bac`) y después (`e75349ed`). Se calculó el p95 de cada serie de 500, sin promediar percentiles.

|Movimientos iniciales|Alta anterior|Alta final|Edición anterior|Edición final|
|---:|---:|---:|---:|---:|
|10.000|0,6657 / 0,9360|0,4830 / 0,7118|0,4790 / 0,6860|0,4315 / 0,6573|
|50.000|0,6688 / 0,9057|0,4741 / 0,6644|0,4740 / 0,6847|0,4193 / 0,5656|
|100.000|0,6655 / 1,2279|0,4701 / 0,7698|0,4864 / 0,9335|0,4129 / 0,7000|

Ninguno de los seis p95 empeoró en la serie final. Son ejecuciones separadas con variabilidad entre bloques. En el control de 100.000, por ejemplo, los p95 parciales del alta variaron entre 0,7958 y 1,3188 ms. Estos resultados no garantizan el mismo cambio en un teléfono.

- Por tamaño se repitió cada alta con la misma clave, se editaron los 500 importes de 1,23 a 1,24 y se descartaron 100 movimientos. Se comparó la cola completa antes y después de reabrir. Los 400 reintentos conservaron el ID y la edición.
- La sincronización aplicó 400 movimientos por tamaño, sin rechazos, reintentos del motor ni revisiones. El segundo ciclo aplicó cero. La [comparación por páginas](../../experiments/cloudflare/scale/movement-fixtures.mjs) comprobó cada fila y el saldo contra PostgreSQL local en PGlite. Cada saldo bajó exactamente 496,00.
- [La cola](../../lib/offline/outbox.ts) evita dos lecturas por alta y por operación de grupo. Para editar o borrar consulta una vez la última operación del mismo espacio, dando prioridad a los envíos en curso. Una primera variante con subconsulta elevó el p95 de edición con 10.000 filas de 0,6860 a 0,7928 ms y se descartó.
- Se reprodujeron y corrigieron en local la fusión entre espacios, el acceso a un movimiento de otro espacio y el reemplazo de una fila por una reserva de ID incoherente. En este último caso se revierte también el consumo del ID. Las [pruebas de la cola](../../lib/offline/__tests__/outbox.test.ts), [del almacén](../../lib/offline/__tests__/movement-scale.test.ts) y [del motor](../../lib/offline/__tests__/runtime.test.ts) cubren estos casos sintéticos.

## Movimientos con historiales grandes

El [ensayo del motor](../../experiments/cloudflare/scale/history-writes.test.mjs) usa SQLite en memoria y llama a `OfflineRuntime` con 10.000 movimientos, 10.000 registros de ingresos y 10.000 pagos de suscripciones. Alterna cuatro bloques de 50 por flujo, sin índices, con índices, con índices y sin índices. Compara la misma implementación final en los dos modos y comprueba los planes de consulta.

|Flujo|Sin índices, mediana / p95 (ms)|Con índices, mediana / p95 (ms)|Mejora p95|
|---|---:|---:|---:|
|Editar|22,899 / 27,066|0,756 / 0,959|96,5 %|
|Anular|22,942 / 26,308|0,735 / 0,941|96,4 %|
|Eliminar|43,561 / 47,573|0,748 / 0,945|98,0 %|

Los [dos índices parciales](../../lib/offline/schema.ts) localizan `movement_id` dentro del JSON de los historiales. El motor comprueba ambos vínculos dentro de la transacción, incluso si faltan los metadatos del movimiento. La versión anterior solo buscaba el vínculo inverso de ingresos. En la comparación previa con esa comprobación, el p95 pasó de 13,284 a 1,042 ms al editar, de 12,448 a 0,939 ms al anular y de 41,806 a 1,017 ms al borrar.

Se aplicaron 600 cambios, 200 de cada clase. PostgreSQL y SQLite coincidieron en los 9.800 movimientos finales, en el saldo y en los importes y vínculos de los 20.000 registros de historial. Se verificó la conservación de cuatro decimales en ingresos. Los índices conservan `user_version` y se crean al abrir una base existente. Sigue pendiente medir en teléfono su coste de creación, espacio y mantenimiento al descargar datos.

## Cola web real en dos navegadores

La [prueba web](../../experiments/cloudflare/scale/browser-queue.test.mjs) carga los módulos de cola de `DarkMoney-cloudflare-b` en `3294722` en perfiles temporales. Playwright intercepta la página de prueba y bloquea otras rutas. Se usaron IndexedDB y Web Locks reales con desconexión simulada del navegador. El adaptador de pruebas entrega las escrituras a `push_batch` en PostgreSQL local y usa la misma clave e ID reservado al reintentar. No se ejecutó la interfaz web completa ni el transporte de producción.

|Navegador en Windows|Altas medidas|Mediana / p95 en ms, última ejecución|Confirmadas sin duplicar|
|---|---:|---:|---:|
|Chrome 159.0.8154.113|100|0,7 / 0,9|100|
|Edge 159.0.4402.78|100|1,1 / 1,3|100|

Cada navegador conservó las 100 filas tras cerrar y volver a abrir su perfil. Se comprobaron doble alta concurrente, bloqueo entre pestañas, aislamiento de otra cuenta y otro espacio, y pérdida simulada de la primera respuesta después de confirmar en PostgreSQL. Se observaron 101 envíos, un reintento reconocido y 100 movimientos únicos. Se verificaron las claves, importes y descripciones en una copia móvil de SQLite. El saldo pasó de 500,00 a 350,50. El cierre fue ordenado. Quedan pendientes cierres forzados, redes físicas y el recorrido completo de la app.

## Siete conexiones y 500 MiB

La [prueba de PostgreSQL 16](../../experiments/cloudflare/scale/postgres-memory.test.mjs) usa un contenedor local sin red ni puertos, 100.000 movimientos, 100 suscripciones y 10.000 pagos. Siete sesiones de un mismo miembro alternaron 100 lecturas por ruta y sesión, tras calentar ambas. Se verificaron siete procesos diferentes y 3,49 s de solapamiento de las ventanas de medición. El equipo ejecutaba otras pruebas durante esta serie. Los tiempos son internos del servidor.

|Lectura|Muestras|Mediana / p95 (ms)|Bytes de respuestas JSON|
|---|---:|---:|---:|
|Historial completo de identificadores|700|26,959 / 34,558|42.952.700|
|Marca de historial vigente|700|7,851 / 12,624|1.670.900|

El p95 disminuyó un 63,5 % y los bytes un 96,1 %. Se comprobó el contenido de cada par, la primera lectura completa y una edición posterior de siete céntimos. El contenedor registró 173,19 MiB antes, 173,57 MiB después y 222,59 MiB de pico acumulado. Se observó cero swap y cero eventos por falta de memoria con el intercambio deshabilitado. El pico incluye preparación, conexiones y ambas variantes. No se puede deducir una reducción de RAM del servicio alojado ni dar por resuelta su alerta.

## Comparación de la fase B

La [prueba HTTP con reservas agrupadas](../../experiments/cloudflare/phase-b/performance.test.mjs) se repitió por separado después de la suite B. Se usaron PGlite y Miniflare, autorización sintética, la misma conexión de bucle local y 100 muestras por motor y flujo. Los tiempos de esta tabla corresponden a la repetición aislada. El escenario empieza con 100 movimientos y usa SQLite en memoria.

|Flujo|PostgreSQL, mediana / p95 (ms)|D1, mediana / p95 (ms)|
|---|---:|---:|
|Inicio en frío|66,238 / 82,671|65,882 / 78,401|
|Inicio en caliente|16,051 / 24,525|18,366 / 27,420|
|Panel|0,232 / 0,374|0,229 / 0,283|
|Historial|0,546 / 0,762|0,563 / 0,706|
|Guardado local|0,354 / 0,527|0,349 / 0,549|
|Confirmación|22,322 / 31,305|29,679 / 37,076|
|Regreso del segundo plano|15,860 / 23,322|18,274 / 26,843|

Los dos motores terminaron con 200 movimientos, saldo 800,00, cola vacía, cero errores y cero reintentos. Cada uno recibió 1.100 peticiones. En el simulador de D1 se registraron 1.800 llamadas, 9.700 consultas, 46.398 filas leídas y 2.900 escritas. Son cifras de laboratorio y no una proyección de facturación mensual.

**D1 no alcanza el criterio de cambio.** El p95 de confirmación es un 18,4 % mayor y tendría que bajar a 21,914 ms para lograr una mejora del 30 %. Durante la suite B, con otras pruebas activas, también fue mayor, 44,214 frente a 29,841 ms. El guardado local se midió antes de la red y usa el mismo código. La diferencia del p95 de 0,022 ms en la repetición aislada impide certificar que el cambio de servicio no empeore el guardado. No establece que el servicio la cause.

Para continuar conviene medir las escrituras de `push_batch` y la lectura de pagos en el Worker. Los tiempos medios de ambas llamadas fueron 11,227 y 6,973 ms en D1, frente a 6,014 y 4,371 ms en PostgreSQL. Mantener PostgreSQL como único escritor y repetir el ensayo en dispositivos antes de considerar un cambio.

El [ensayo posterior de confirmación](confirmacion-worker.md) reunió el alta y la primera página de cambios en una petición. Incluye la recuperación de la cola si se pierde o se altera el recibo y la comparación con 100.000 movimientos.

## Comprobaciones complementarias

- Pasaron 2.030 pruebas de Jest en 265 suites. Se excluyeron cuatro archivos que pueden cargar capturas financieras locales, incluidos los casos de `phase3-calculations`. No se usaron esas capturas.
- Pasaron presupuesto, 66 casos de sincronización con PostgreSQL, importes de catálogos, movimientos, 14 entradas de prueba de cuentas, panel y paridad, 87 pruebas del laboratorio A y 13 de la fase B. El laboratorio comprueba también el vaciado de la cola, sesiones, revocación, adjuntos y recuperación.
- Los comandos individuales `test:accounts`, `test:dashboard` y `test:parity` siguen fallando por la [configuración anterior de módulos Node16](inventario.md). Las 14 entradas se ejecutaron con el [verificador existente](../../experiments/cloudflare/smoke.mjs) y resolución de módulos compatible con la app. ESLint mantiene 34 errores por la regla ausente `import/first` y 420 advertencias.
- Pasaron TypeScript, `git diff --check`, la verificación de tres paquetes compartidos y las seis pruebas de exportación. Se exportaron localmente ambos paquetes Hermes con las tres opciones de lectura experimental apagadas. Se comprobó la presencia de los dos índices y de las funciones de lectura habituales en iOS y Android, y la ausencia de `pull_changes_delta`, `pull_changes_with_history` y `sync_live_ids_since`. No se publicaron ni instalaron.
- No se detectó un teléfono conectado. Siguen pendientes la [prueba física](../OFFLINE_DEVICE_TEST.md), el cifrado en el binario real, la medición de RAM alojada y la comparación en redes equivalentes. No se modificaron pestañas, listas ni gestos.

## Reproducción local

Requiere Node con `node:sqlite`, dependencias de la app y del laboratorio, la copia web indicada en el [laboratorio](../../experiments/cloudflare/README.md), Chrome, Edge y Docker local con la imagen `postgres:16-alpine` ya disponible. Ejecutar desde DarkMoneyApp.

```powershell
node --test --test-concurrency=1 experiments/cloudflare/scale/history-writes.test.mjs experiments/cloudflare/scale/local-save.test.mjs
node --test experiments/cloudflare/scale/browser-queue.test.mjs
node --test --test-name-pattern="grouped reservations" experiments/cloudflare/phase-b/performance.test.mjs
node --test --test-name-pattern="versioned subscription" experiments/cloudflare/scale/postgres-memory.test.mjs
node node_modules/jest/bin/jest.js --ci --maxWorkers=3 --testPathIgnorePatterns 'node_modules|real-data-parity|phase3-calculations'
npm.cmd run verify --prefix experiments/cloudflare
npm.cmd run test:b --prefix experiments/cloudflare
```
