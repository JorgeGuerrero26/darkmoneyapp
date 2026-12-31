# DarkMoney · Sincronización de hasta 100.000 movimientos

31 de diciembre de 2026 · Pruebas locales con datos ficticios. [Decisión de fase B](fase-b.md) y [diagnóstico del panel de Supabase](memoria-supabase.md).

**Recomendación.** Mantener PostgreSQL como único escritor. La copia local ya puede completar las 100 páginas del ensayo, consultar saldos y guardar gastos sin recorrer el historial completo en JavaScript. La mejora más grande al reabrir depende de una función opcional del servidor. Sigue desactivada. Este ensayo no demuestra que haya desaparecido la alerta de memoria de Supabase ni que D1 supere el criterio de la fase B.

El [ensayo posterior de confirmación](confirmacion-supabase.md) desglosa el tiempo de guardado y sincronización. Añade una segunda función opcional y repite las pruebas con hasta 10.000 pagos de suscripciones. Las cifras de este documento corresponden a la primera revisión.

## Qué se corrigió

- En la referencia `3f3d6e01`, la primera descarga de 100.000 movimientos se interrumpió al alcanzar el límite de 50 páginas. [El motor](../../lib/offline/sync-engine.ts) admite ahora hasta 250 páginas por ciclo, de hasta 1.000 filas por tabla. Solo vuelve a pedir tablas con continuación. Rechaza páginas de continuación ausentes, vacías con más datos anunciados y cursores cíclicos. Una página fallida conserva el último punto confirmado.
- Los movimientos se importan en [lotes de 32](../../lib/offline/movement-store.ts). Filas, cursores y marcas de disponibilidad se confirman en una misma transacción por página. Se protegen las filas con operaciones locales pendientes. Para 13 tablas se actualizan cursores y marcas en hasta dos llamadas a SQLite.
- Los [índices locales](../../lib/offline/schema.ts) permiten consultar la clave de deduplicación y sumar movimientos aplicados por cuenta. Se añaden sin subir la versión del archivo. Inicio filtra en SQLite por el intervalo solicitado, con inicio incluido y fin excluido. Categorías recibe conteo y última fecha por categoría. Se conservaron importes, fechas originales, estados y orden. Otros informes aún pueden leer el historial completo.
- El [adaptador](../../lib/offline/supabase-transport.ts) conserva la interfaz anterior por defecto. La web y los clientes antiguos pueden seguir usando `sync_live_ids`. El piloto no publica clientes, ni envía movimientos a Cloudflare.

## Comparación del motor

Windows con Node 26, SQLite de Node y PostgreSQL local mediante PGlite. Una cuenta del espacio de prueba parte de 500,00. Hay ingresos, gastos, estados pendientes y aplicados, fechas repetidas y un gasto de otro espacio que no debe aparecer. La referencia es anterior a los cambios. El control actual usa el cliente optimizado con la función antigua y sin instalar la migración nueva. La versión opcional usa el mismo cliente con la migración instalada en la base temporal.

La carga inicial se midió **una vez** por tamaño y variante. Las solicitudes a tablas cuentan la suma de las tablas pedidas en todas las páginas, independientemente de cuántas filas devolvieran.

|Movimientos|Referencia (ms)|Cliente actual (ms)|Con versión (ms)|Páginas actuales|Tablas pedidas antes → ahora|SQLite actual (bytes)|
|---:|---:|---:|---:|---:|---:|---:|
|10.000|751|509|503|10|130 → 22|9.281.536|
|50.000|3.456|2.239|2.194|50|650 → 62|45.006.848|
|100.000|Interrumpida tras 50 páginas|4.436|4.444|100|650 hasta el fallo → 112|89.812.992|

Los archivos SQLite de referencia ocupaban 9.154.560 y 44.425.216 bytes con 10.000 y 50.000 filas. El aumento con los índices locales fue de aproximadamente 1,4 % y 1,3 %. Se estimó con tamaño de página por número de páginas al hidratar. No incluye adjuntos, archivos auxiliares ni memoria del proceso.

### Latencias por flujo

Cada celda muestra **mediana / p95 en milisegundos** de 100 repeticiones por tamaño y variante. El p95 es la muestra 95 de 100 ordenadas. Cada serie se ejecutó por separado. La referencia de 100.000 se interrumpió antes de medir y la consulta diaria se añadió después de la referencia.

#### 10.000 movimientos

|Flujo|Referencia|Cliente actual sin migración|Con versión opcional|
|---|---:|---:|---:|
|Primera página remota|39,260 / 44,051|39,623 / 43,068|38,689 / 41,382|
|Sin cambios|5,890 / 7,397|5,687 / 8,235|5,531 / 7,194|
|Saldo|5,346 / 6,222|0,408 / 0,556|0,413 / 0,512|
|Historial|0,266 / 0,419|0,250 / 0,402|0,248 / 0,333|
|Día de Inicio|—|0,146 / 0,240|0,148 / 0,188|
|Guardado local|9,962 / 11,193|0,227 / 0,474|0,230 / 0,342|
|Confirmación|8,273 / 11,273|7,127 / 9,214|6,788 / 9,625|
|Reapertura forzada|72,828 / 79,712|72,298 / 79,437|6,779 / 9,226|

#### 50.000 movimientos

|Flujo|Referencia|Cliente actual sin migración|Con versión opcional|
|---|---:|---:|---:|
|Primera página remota|39,587 / 43,289|39,009 / 41,713|39,913 / 43,862|
|Sin cambios|5,814 / 6,990|5,462 / 6,254|5,429 / 6,534|
|Saldo|30,406 / 32,769|1,702 / 2,020|1,757 / 2,165|
|Historial|0,333 / 0,477|0,274 / 0,377|0,285 / 0,417|
|Día de Inicio|—|0,432 / 0,533|0,447 / 0,750|
|Guardado local|50,959 / 54,400|0,252 / 0,370|0,263 / 0,422|
|Confirmación|7,760 / 9,761|6,887 / 9,799|7,163 / 10,914|
|Reapertura forzada|330,253 / 352,358|316,810 / 333,602|6,775 / 10,334|

#### 100.000 movimientos

|Flujo|Referencia|Cliente actual sin migración|Con versión opcional|
|---|---:|---:|---:|
|Primera página remota|—|37,541 / 41,115|40,022 / 42,846|
|Sin cambios|—|5,180 / 6,079|5,356 / 7,197|
|Saldo|—|3,326 / 3,781|3,457 / 4,281|
|Historial|—|0,295 / 0,649|0,311 / 0,487|
|Día de Inicio|—|0,859 / 1,670|0,894 / 1,190|
|Guardado local|—|0,295 / 0,585|0,293 / 0,470|
|Confirmación|—|7,116 / 9,017|7,433 / 10,327|
|Reapertura forzada|—|621,963 / 658,042|6,577 / 8,908|

La primera página solicita 1.000 movimientos sin cursor. El historial lee 50. El día de Inicio compara todos los ID y su orden con PostgreSQL. El guardado mide la creación local y la confirmación incluye el envío de una operación y la actualización del motor. La reapertura crea un motor nuevo con la misma copia local y fuerza el cotejo, dentro de los cinco minutos posteriores a la carga. No se incluyen renderizado de la pantalla, red real ni puente nativo.

### Integridad y volumen de respuesta

Se comparó cada fila JSON con PostgreSQL en bloques de 1.000 tras la carga, tras 100 altas y después de un borrado remoto. Cada gasto de 1,23 se intentó guardar dos veces con la misma clave. Se exigió el mismo ID, una sola operación en cola y una sola aplicación, sin rechazos, reintentos ni revisión manual. La cola quedó vacía. Se contrastaron ingresos, gastos y saldos al céntimo, además de excluir el segundo espacio. El borrado se detectó en la siguiente reapertura y sumó 123 céntimos al saldo. En las seis combinaciones actuales se observaron cero diferencias, duplicados o pérdidas.

|Iniciales|Filas tras 100 altas y un borrado|Saldo antes del borrado (céntimos)|Bytes de listas sin migración|Bytes de listas con versión|
|---:|---:|---:|---:|---:|
|10.000|10.099|-90.988|4.995.561|74.461|
|50.000|50.099|-605.170|29.235.561|314.461|
|100.000|100.099|-1.247.917|59.540.712|614.462|

Los bytes corresponden al objeto de listas de ID de todas las tablas serializado en JSON, una lectura completa más 100 reaperturas, antes del borrado. La versión coincidió las 100 veces. No se incluyen otros campos de la respuesta, el transporte ni el resto de la sincronización. El ensayo de memoria que sigue mide otro conjunto de bytes.

### Interpretación y variabilidad

- Con 50.000 movimientos y la función antigua, el p95 de guardado local bajó de 54,400 a 0,370 ms y el de saldo de 32,769 a 2,020 ms. Ambos superaron el umbral del 30 %. La reapertura solo mejoró un 5,3 % al seguir descargando todos los identificadores.
- Con 100.000 y el mismo cliente, la versión opcional redujo el p95 de reapertura de 658,042 a 8,908 ms, un 98,6 %. Se aplica a reaperturas cercanas sin borrados. Al detectar un cambio o vencer la marca se sigue pagando el coste de una lista completa.
- **La confirmación sigue pendiente de validación.** Con 50.000, su p95 pasó de 9,761 ms en la referencia a 9,799 ms con el cliente actual y 10,914 ms con la función opcional. En otra ejecución de esta última se midieron 8,954 ms. Con 100.000 se registraron 9,017 y 10,327 ms respectivamente sin la versión opcional y con ella. También hubo variación en la consulta sin cambios. Las series separadas no bastan para determinar la causa ni garantizar que el guardado completo no empeore.
- En una primera ejecución de la variante opcional a 100.000 se obtuvieron 4.263 ms de carga, 0,434 ms de p95 de guardado y 7,598 ms al reabrir. Las tablas anteriores corresponden a la repetición final de ambas rutas con el mismo programa y sin otras suites en ejecución.

En el plan de PostgreSQL local con 100.000 movimientos y el rol autenticado, `EXPLAIN (ANALYZE, BUFFERS)` mostró `movements_ws_updated_idx` en la descarga incremental con 1.065 aciertos de bloques compartidos. La agregación ordenada de todos los ID recorrió `movements_pkey` con 102.000 aciertos. En ambas consultas se observaron cero bloques temporales escritos. Esos contadores pueden incluir varios accesos a un mismo bloque. SQLite eligió el índice de cobertura `movements_ws_posted_source_idx` para los egresos y `movements_ws_dedupe_idx` para la clave de deduplicación.

## Prueba independiente de memoria con PostgreSQL 16

[Dos contenedores temporales locales](../../experiments/cloudflare/scale/postgres-memory.test.mjs) con PostgreSQL 16.15, límite de 500 MiB cada uno, sin red, sin intercambio, `shared_buffers=64MB` y `work_mem=4MB`. Cada variante realizó una lectura completa de calentamiento y 100 llamadas solo para movimientos, sin borrados, como usuario autenticado. Se midió la función dentro de PostgreSQL y se sumaron los bytes de cada respuesta convertida a texto. Se excluyen transporte, interfaz y calentamiento.

|Consulta con 100.000 movimientos|Mediana (ms)|p95 (ms)|Bytes en 100 respuestas|Memoria antes → después (MiB)|Pico acumulado antes → después (MiB)|
|---|---:|---:|---:|---:|---:|
|Lista completa|358,089|384,168|68.897.000|212,97 → 215,24|222,22 → 225,64|
|Versión coincidente|0,101|0,153|17.700|152,25 → 152,50|160,91 → 161,64|

En ambos casos se registraron cero eventos de agotamiento de memoria, cero procesos terminados por ese motivo, cero interbloqueos y un archivo temporal de 1.400.000 bytes acumulado desde la preparación. El intercambio estaba deshabilitado. Los contenedores ya tenían cantidades distintas de memoria en uso y caché al empezar. Los picos son del grupo de control completo. **No se puede atribuir la diferencia de RAM a la optimización.** La prueba sí demuestra que en este caso disminuyeron el trabajo repetido y el volumen de respuesta.

El indicador SEVERE de la captura se refiere a memoria comprometida. Los 1,31 GB de compromiso y el 38 % de RAM media son medidas diferentes. El límite artificial de 500 MiB no identifica la configuración del proyecto. Conviene contrastar intervalos coincidentes de compromiso, RAM, actividad de intercambio, latencia, conexiones, cancelaciones y reinicios del servicio antes de decidir un cambio de capacidad.

## Condiciones de seguridad y retorno

- La [migración local](../../supabase/migrations/20261231103000_sync_live_ids_since.sql) crea `sync_movement_versions` con `workspace_id bigint` como clave primaria y `version uuid` obligatoria. La política de lectura exige membresía. El cliente autenticado carece de permisos de escritura sobre esa tabla. La función pública `sync_live_ids_since` respeta los permisos del llamante. La función interna para los disparadores tiene ámbito restringido y ruta de búsqueda vacía.
- Se valida de nuevo el usuario y la membresía en cada consulta. La marca está vinculada al usuario, espacio y versión. Solo se omite la lista de movimientos cuando el servidor confirma la coincidencia. El resto de tablas conserva la conciliación completa. Las altas se reciben por la descarga incremental. Los borrados, traslados, cambios de ID, cambios de membresía y vaciado de tablas invalidan la versión en la misma transacción.
- La marca se reutiliza durante menos de cinco minutos después del último cotejo completo. Reabrir no prolonga el plazo. Reloj atrasado, cola pendiente, rechazo o versión ausente obligan al cotejo completo cuando corresponde conciliar. Una lista mal formada aborta la operación. La ausencia de la nueva función permite volver a la anterior. Los errores de red o de autorización se propagan.
- [Pruebas de permisos](../../experiments/cloudflare/scale/reconciliation.test.mjs) con dos usuarios y dos espacios, operaciones revertidas, cambio de ID, traslado y borrado, revocación y reingreso, vaciado, ausencia de versión y compatibilidad anterior. Los [casos del motor](../../lib/offline/__tests__/sync-priority.test.ts) cubren protección de pendientes y reversión de la página ante un fallo de escritura de cursores.
- Antes de habilitarlo en un entorno de pruebas separado, revisar todas las políticas reales de visibilidad de movimientos, el coste de disparadores bajo borrados masivos y la contención de escrituras por espacio. Si alguna política depende de más campos, hay que invalidar también la marca al cambiarlos. Para regresar a la ruta anterior se prepara el cliente con `EXPO_PUBLIC_OFFLINE_MOVEMENT_VERSIONS=0`. Mantener disponible la función antigua y comprobar de nuevo filas, saldos y cola antes de retirar cualquier componente.

## Verificación y próximos pasos

- Pasaron 2.052 pruebas Jest en 269 suites, TypeScript, tres paquetes compartidos, cinco pruebas de actualización, 66 casos de sincronización con PostgreSQL, 87 del laboratorio A, 13 de fase B y las pruebas de escala, memoria y permisos anteriores. Las exportaciones locales de iOS y Android terminaron correctamente con el indicador apagado. No se publicó ni instaló ninguna compilación. La revisión de web está descrita en el [informe anterior](memoria-supabase.md).
- El lint general conserva 34 errores por la regla ausente `import/first` y 420 avisos. Siguen pendientes las mediciones en iPhone, Android y navegador con redes reales. No se tocaron pestañas, gestos ni componentes de lista.
- Coste adicional del ensayo local de US$0. El [modelo de la fase A](informe.md#presupuesto-mensual) estima US$5 al mes con los supuestos de referencia de Cloudflare y Supabase gratuito. No se ha contratado nada. Ese importe no garantiza un coste máximo ni permite estimar la memoria del servicio alojado.
- Próxima decisión de fase B tras comparar en las mismas condiciones los dos servicios con datos ficticios, 100 muestras por flujo y dispositivo, al menos 30 % de mejora del p95 en flujos lentos, sin degradar guardado ni errores. Verificar la transición entre modo avión y red, cierre forzado, dos dispositivos, permisos, cola vacía y conciliación exacta. Mantener aplazada la fase C.

## Reproducción local

Desde la raíz de DarkMoneyApp con las dependencias del proyecto y del laboratorio instaladas. Ejecutar en serie sin otros procesos de pruebas. El último comando requiere Docker local con `postgres:16-alpine` ya disponible y cgroup v2. No se necesitan credenciales de Supabase ni Cloudflare.

```powershell
node --test experiments/cloudflare/scale/reconciliation.test.mjs
$env:DM_SCALE_FULL_IDS = '1'
node --test --test-reporter=spec experiments/cloudflare/scale/movements.test.mjs
$env:DM_SCALE_FULL_IDS = '0'
node --test --test-reporter=spec experiments/cloudflare/scale/movements.test.mjs
Remove-Item Env:DM_SCALE_FULL_IDS
node --test --test-concurrency=1 experiments/cloudflare/scale/postgres-memory.test.mjs
```

`DM_SCALE_FULL_IDS` selecciona el control del [ensayo de escala](../../experiments/cloudflare/scale/movements.test.mjs) y no cambia la configuración de la aplicación.
