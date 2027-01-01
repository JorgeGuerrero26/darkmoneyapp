# DarkMoney · Historial de pagos de suscripciones

31 de diciembre de 2026. Seguimiento del [ensayo de confirmación](confirmacion-supabase.md) con datos ficticios. La ruta nueva se probó localmente con PostgreSQL 16.15, PGlite y SQLite. No se han desplegado funciones, contratado servicios ni trasladado datos reales.

## Qué se evita

El ensayo anterior requería devolver hasta 10.000 identificadores de pagos al confirmar un gasto ajeno a las suscripciones. La versión candidata comprueba los padres visibles antes de enviar de nuevo el historial. La base sigue comprobando el permiso en cada lectura. Si cambia una suscripción visible, cambia su conjunto de pagos o vence la comprobación local, el cliente vuelve a cotejar los identificadores.

- La [primera migración](../../supabase/migrations/20261231164600_subscription_history_versions.sql) crea `sync_subscription_versions`. La clave primaria `subscription_id bigint` referencia la suscripción y sigue sus cambios y borrados en cascada. La columna `version uuid` contiene una marca aleatoria. Ambas son obligatorias. La tabla no contiene importes ni listas de pagos. La política de lectura exige membresía y visibilidad del padre. Los clientes no pueden escribir marcas.
- Al insertar, editar o eliminar pagos se renueva una marca por padre afectado en la misma sentencia. Un traslado entre suscripciones incluye ambos padres. Se cubren vaciado de la tabla y reversión de transacciones. `pull_changes_with_history` usa los permisos del llamante y deriva la marca de usuario, espacio y conjunto ordenado de padres con sus versiones. Se consulta el historial si falta la marca o el cursor, o si la marca difiere. Si la respuesta necesita más páginas, no se guarda una marca de historial completo.
- El [motor](../../lib/offline/sync-engine.ts) y la [validación de la copia](../../lib/offline/subscription-history.ts) limitan la reutilización a menos de cinco minutos desde el último cotejo completo. Las respuestas sin cambios no prolongan el plazo. Un cambio local de pagos invalida la marca en la misma transacción de SQLite. Antes de aceptar una respuesta sin filas, se comprueba que se envió la misma marca y que siga vigente en el dispositivo.
- Una conciliación forzada, un reloj atrasado, una operación pendiente, un error de envío, un rechazo o un reintento impiden enviar una marca reutilizable. Si la lista del servidor contiene pagos desconocidos anteriores al cursor, el motor vuelve a leer desde el principio una sola vez. Si persiste la discrepancia, aborta la última página antes de borrar o confirmar el cursor. La reparación funciona también con la ruta anterior.
- La [segunda migración](../../supabase/migrations/20261231165400_subscription_history_cursor.sql) corrige una diferencia reproducida con un pago editado de 12,34 a 12,41. La edición conservó `updated_at` y la lectura incremental original omitió los siete céntimos. Cuando la fila cambia y su marca no avanza, un disparador anterior a la escritura actualiza solo `updated_at` con la hora del servidor o la fecha anterior más un microsegundo, tomando la posterior. Los importes y las fechas de pago, creación y vencimiento se conservan según la edición solicitada. No hay actualización de filas históricas al instalarlo.

## Comparaciones en el cliente

En cada [serie](../../experiments/cloudflare/scale/confirmation.test.mjs) se alternaron dos rutas en orden A, B, B, A. Se midieron 100 gastos por ruta y escenario en la misma copia y con la misma cuenta. La primera serie compara la lectura conjunta anterior con la candidata, ambas con dos llamadas contando el envío. La segunda parte de las consultas separadas de la app, con tres llamadas. La candidata utiliza dos. La carga inicial, la reposición de ID y el primer cotejo completo quedan fuera de las muestras.

Se intentó guardar dos veces el mismo gasto de 1,23. En cada ciclo se exigieron una operación pendiente, una confirmación, cero reintentos, cero rechazos y cola vacía. Se cotejaron todos los movimientos contra PostgreSQL, los saldos al céntimo, los identificadores y los importes del historial, excluyendo los de un segundo espacio. Tras medir, se modificó un pago de 19,29 a 19,36 sin adelantar su marca y luego se borró. Se comprobó que llegó exactamente una fila modificada, que el borrado se aplicó y que la siguiente comprobación volvió a omitir la lista.

La tabla expresa **p95 en milisegundos**. La confirmación empieza después del guardado local e incluye envío, lectura y aplicación de la respuesta. El porcentaje compara la confirmación con su control. Son tiempos del motor sin red móvil, interfaz ni puente nativo.

|Control|Movimientos|Pagos|Guardado A → B|Confirmación A → B|Mejora de confirmación|
|---|---:|---:|---:|---:|---:|
|Conjunta|10.000|0|0,270 → 0,291|8,179 → 7,455|8,9 %|
|Conjunta|50.000|100|0,298 → 0,346|6,019 → 5,540|8,0 %|
|Conjunta|100.000|100|0,295 → 0,332|7,592 → 6,364|16,2 %|
|Conjunta|100.000|10.000|0,329 → 0,305|16,345 → 6,041|63,0 %|
|Separada|10.000|0|0,298 → 0,266|11,024 → 6,319|42,7 %|
|Separada|50.000|100|0,261 → 0,317|10,049 → 6,582|34,5 %|
|Separada|100.000|100|0,252 → 0,255|10,000 → 4,889|51,1 %|
|Separada|100.000|10.000|0,330 → 0,303|18,142 → 5,902|67,5 %|

En el caso de 100.000 movimientos y 10.000 pagos, la mediana de confirmación pasó de 12,569 a 4,281 ms frente a la consulta conjunta, y de 14,141 a 4,314 ms frente a las consultas separadas. Los 100 fragmentos JSON de historial sumaron 4.907.186 bytes con la lectura conjunta y 10.900 bytes con la marca. La reducción fue del 99,8 % en ese fragmento. Este conteo excluye el resto de las tablas y el transporte.

La primera ejecución, previa al ajuste de la marca de actualización, dio 15,083 frente a 5,194 ms de p95 con el control conjunto y 17,951 frente a 5,473 ms con el control separado para ese mismo escenario. Las dos series finales volvieron a comprobar las altas, los cambios de importe y el borrado. Pasaron las 1.600 confirmaciones finales sin diferencias, operaciones repetidas o pérdidas observadas.

El p95 de confirmación superó el 30 % de mejora en los cuatro escenarios frente a las consultas separadas. La mejora adicional frente a la consulta conjunta fue menor del 30 % en los tres casos con historiales pequeños. El guardado local se ejecuta antes de la consulta. Su p95 subió hasta 0,056 ms en algunos casos y bajó en otros. No se considera acreditada la condición completa de guardado sin regresiones.

## PostgreSQL 16.15 con límite de 500 MiB

En el [ensayo nativo](../../experiments/cloudflare/scale/postgres-memory.test.mjs) el contenedor temporal estaba desconectado de la red y sin intercambio. Se generaron 100.000 movimientos y 10.000 pagos, más filas ajenas al usuario. Se dejó un movimiento por descargar. Se alternaron 100 pares de llamadas en la misma instantánea tras calentar ambas rutas. Se comparó la respuesta completa inicial, el resto de las tablas y la vigencia de la marca. Después se comprobó una edición de siete céntimos sin cambio de fecha aportado por el escritor.

|Lectura|Mediana (ms)|p95 (ms)|Respuesta JSON acumulada (bytes)|
|---|---:|---:|---:|
|Conjunta sin versión|6,252|7,086|6.136.100|
|Con versión vigente|1,080|1,426|238.700|

El p95 de lectura se redujo un 79,9 % y el tamaño de las respuestas completas un 96,1 %. Se contó la conversión a texto de la respuesta JSON de PostgreSQL. El tiempo se midió dentro del servidor, sin red ni móvil. La memoria del contenedor pasó de 173,39 a 173,93 MiB. El pico acumulado fue de 181,41 MiB. No hubo eventos de agotamiento ni procesos terminados por falta de memoria. Las dos rutas usaron el mismo contenedor. Este ensayo no atribuye una reducción de RAM al cambio ni resuelve la alerta SEVERE del servicio alojado.

### Efecto del número de suscripciones

Se repitió el ensayo nativo en contenedores independientes con la misma cantidad de movimientos y pagos. Los 10.000 pagos se distribuyeron entre una o cien suscripciones visibles, manteniendo otra suscripción ajena al usuario. En ambos casos se comprobó de nuevo la edición de siete céntimos.

|Suscripciones visibles|p95 conjunto (ms)|p95 con marca (ms)|Mejora|Pico del contenedor (MiB)|
|---:|---:|---:|---:|---:|
|1|7,520|1,532|79,6 %|240,91|
|100|9,389|2,658|71,7 %|178,14|

Los consumos de partida de los contenedores eran 234,29 y 174,03 MiB respectivamente. El cambio de pico no permite inferir que el segundo escenario ahorre memoria. Esta repetición es la que reproduce el comando actual de PostgreSQL nativo.

## Seguridad, compatibilidad y retorno

Los [casos de PostgreSQL y SQLite](../../experiments/cloudflare/scale/history-versions.test.mjs) cubren usuarios y espacios distintos, permisos, cambios en otro espacio, altas en lote, ediciones, movimientos entre padres, traslado del padre, borrado en cascada, truncado y reversión. Se probaron la caducidad, reloj atrasado, conciliación forzada, respuesta de versión incorrecta y desaparición de una fila local mientras llegaba la respuesta. Se recuperaron los pagos antiguos del espacio nuevo sin dejarlos visibles en la copia del anterior.

El [adaptador de Supabase](../../lib/offline/supabase-transport.ts) conserva el protocolo anterior. Para habilitar el piloto en un entorno de prueba hacen falta `EXPO_PUBLIC_OFFLINE_PULL_DELTA=1` y `EXPO_PUBLIC_OFFLINE_SUBSCRIPTION_VERSIONS=1`. La versión de movimientos es independiente. La ausencia de la función nueva permite probar la consulta conjunta y luego la original. Los errores de red y permisos se propagan. Volver a `EXPO_PUBLIC_OFFLINE_SUBSCRIPTION_VERSIONS=0` recupera la lectura anterior. Poner también el indicador de la lectura conjunta a cero recupera las consultas separadas. El cambio de indicadores no retira disparadores en un servidor que ya tenga las migraciones.

## Controles del cliente

Se completaron 2.056 pruebas Jest en 269 suites, 66 escenarios de sincronización contra PostgreSQL, 87 pruebas del laboratorio A, 13 de la fase B, seis pruebas de exportación y la verificación de tres paquetes compartidos. TypeScript y la comprobación de espacios de Git pasaron. El lint general mantiene 34 errores por la regla ausente `import/first` y 420 avisos.

Al exportar de forma consecutiva desde una misma caché, Metro reutilizó la variante apagada en el primer intento de exportar el piloto. La comprobación con una caché aislada permitió reproducir la diferencia en el código Hermes. La [configuración de Metro](../../metro.config.js) separa ahora las transformaciones según las opciones de lectura incremental, versiones de pagos y versiones de movimientos. Una [prueba de compilación](../../scripts/__tests__/ota-export.test.mjs) comprueba las ocho combinaciones y el retorno a la clave inicial.

Con la caché compartida y sin limpiarla entre exportaciones, se verificó la secuencia activado → apagado → activado en iOS y Android. Los paquetes Hermes contenían `pull_changes_with_history` y `pull_changes_delta` solo en las dos exportaciones activadas. La opción independiente de versiones de movimientos permaneció apagada. No se publicaron ni instalaron los archivos. Las pruebas de regresión con el protocolo anterior también pasaron.

## Límites para la fase B

- Mantener las opciones desactivadas hasta validar en dispositivos, con red móvil, modo avión, cambio de cuenta y dos dispositivos. El [ensayo de enero](guardado-local.md) comprobó la cola en Chrome y Edge. Siguen pendientes iPhone, Android y la interfaz web completa. El [plan](../PLAN-CLOUDFLARE.md) conserva las casillas abiertas.
- Antes de aplicar SQL en otro entorno, comprobar que la visibilidad de pagos depende de los mismos padres y permisos. Revisar restricciones, permisos de los disparadores, escrituras concurrentes, cascadas, importaciones históricas y el orden de los disparadores de `updated_at`. Cambios de reglas de visibilidad pueden requerir una invalidación adicional.
- El ahorro corresponde a un historial vigente. La lectura tras cambios, la primera descarga y las reparaciones siguen requiriendo listas completas. El coste de calcular la marca depende del número de suscripciones visibles. Se probaron 1 y 100 suscripciones visibles. El [ensayo con siete sesiones](guardado-local.md#siete-conexiones-y-500-mib) utilizó un mismo miembro. Falta medir espacios con más suscripciones y varios usuarios concurrentes.
- El coste adicional del laboratorio fue US$0. No modifica el [presupuesto estimado](informe.md#presupuesto-mensual) ni autoriza la fase C. PostgreSQL permanece como único escritor.

## Reproducción

Desde la raíz de DarkMoneyApp, con las dependencias del proyecto y del laboratorio ya instaladas. Ejecutar cada medición en serie. La prueba de PostgreSQL nativo requiere Docker local con cgroup v2 e imagen `postgres:16-alpine` disponible.

```powershell
node --test experiments/cloudflare/scale/history-versions.test.mjs
$env:DM_SCALE_HISTORY_VERSIONS = 'bundled'
node --test --test-reporter=spec experiments/cloudflare/scale/confirmation.test.mjs
$env:DM_SCALE_HISTORY_VERSIONS = 'separate'
node --test --test-reporter=spec experiments/cloudflare/scale/confirmation.test.mjs
Remove-Item Env:DM_SCALE_HISTORY_VERSIONS
node --test --test-reporter=spec --test-name-pattern="versioned subscription" experiments/cloudflare/scale/postgres-memory.test.mjs
```
