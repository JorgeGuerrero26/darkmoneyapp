# DarkMoney · Confirmación de gastos sin conexión

31 de diciembre de 2026. Ampliación de las [pruebas de escala en Supabase](escala-supabase.md) con dos rutas de sincronización del mismo cliente. Solo datos ficticios, sin despliegue ni coste adicional.

**Decisión.** La lectura conjunta reduce de tres a dos las llamadas necesarias para confirmar cada gasto en la prueba. En la última serie el p95 de confirmación con 100.000 movimientos y 100 pagos bajó un 43,2 %. Con 10.000 pagos bajó un 14,5 %. El caso más grande no alcanza el 30 % exigido y aún falta probar la experiencia completa en dispositivos. Se mantiene la configuración anterior por defecto y se aplaza el cambio de servicio.

**Revisión posterior.** El [ensayo de versiones del historial](historial-suscripciones.md) aborda el caso de 10.000 pagos con una comprobación por suscripción. Las mediciones de este documento quedan como referencia anterior.

## Qué cambió

Al medir 100 confirmaciones de forma secuencial con 100.000 movimientos, la descarga de las tablas directas ocupó de media 3,34 ms de los 6,86 ms del ciclo. El envío ocupó 1,58 ms, el historial de suscripciones 1,07 ms y la parte restante del motor 0,87 ms. El primer cambio se centró en la lectura.

- La [migración local](../../supabase/migrations/20261231160000_pull_changes_delta.sql) añade `public.pull_changes_delta`. Comprueba la sesión y la membresía. Se ejecuta con permisos del llamante y conserva las políticas de acceso a las filas. Para cada tabla solicitada verifica si existe una fila posterior al cursor compuesto de fecha e ID. Las tablas con cambios, sin cursor o sin una comprobación específica delegan en `pull_changes`. Las demás reciben una página vacía con el mismo cursor y margen temporal de la función original.
- Con `p_with_history` activo, cursor previo del historial y descarga directa terminada, se incluye la primera página de `pull_subscription_occurrences` en la misma respuesta. La [app](../../lib/offline/sync-engine.ts) procesa esa página dentro del ciclo que la recibió. Si falta, utiliza la consulta habitual. Las siguientes páginas conservan el mecanismo anterior. Se comprueban los ID, el espacio y la coherencia de la última página antes de actualizar o eliminar filas locales.
- El [adaptador](../../lib/offline/supabase-transport.ts) usa la nueva función solo con `EXPO_PUBLIC_OFFLINE_PULL_DELTA=1` y una descarga incremental de varias tablas. La carga en frío y las consultas de una sola tabla siguen la ruta original. Si falta la función, la app vuelve a `pull_changes`. Errores de sesión, permisos o red interrumpen la lectura. El indicador es independiente de `EXPO_PUBLIC_OFFLINE_MOVEMENT_VERSIONS`. Ambos quedan a cero en las exportaciones de esta revisión.
- [SQLite](../../lib/offline/movement-store.ts) devuelve una lista de ID por espacio con `json_group_array`. Así se evita crear un objeto en JavaScript por cada fila. El motor rechaza identificadores no representables y mantiene el cotejo completo. Esta mejora local se aplica con las dos rutas del servidor.

## Comprobación de resultados

La [prueba de equivalencia](../../experiments/cloudflare/scale/pull-delta.test.mjs) ejecuta las dos consultas en una misma sentencia de PostgreSQL local mediante PGlite para compartir hora e instantánea. Compara todos los campos de la respuesta original y del historial. Cubre las 13 tablas, cursor inicial y vacío, límites, IDs con fecha idéntica, fracciones de segundo, importes de cuatro decimales, filtros de tablas, cambios en categorías, borrado de pagos, exclusión de otro espacio, acceso anónimo, no miembro y revocación.

Las [pruebas del motor](../../lib/offline/__tests__/sync-priority.test.ts) comprobaron que una continuación utiliza el cursor recibido y que un historial con ID inválido, datos de otro espacio o filas que faltan en la lista final no elimina pagos ni confirma el cursor de ese historial. El [transporte](../../lib/offline/__tests__/supabase-transport.test.ts) se probó con y sin la opción y ante una función ausente o respuesta parcial.

## Medición de 800 confirmaciones

El [ensayo por parejas](../../experiments/cloudflare/scale/confirmation.test.mjs) alternó las rutas anterior y conjunta en orden A, B, B, A hasta completar 100 ciclos por ruta y escenario. Dentro de cada escenario se usaron el mismo servidor PGlite, cuenta, usuario, espacio, espejo SQLite y motor. La reposición de identificadores y el cotejo periódico se dejaron fuera de la ventana medida. Cada alta de 1,23 se intentó dos veces con la misma clave. Se exigió una operación pendiente y una sola aplicación sin reintento, rechazo ni revisión. Al final de cada escenario se compararon todos los movimientos y los saldos con PostgreSQL. También se verificaron los ID, el importe de cada pago y la cola vacía. Sin diferencias financieras, duplicados ni pérdidas en el conjunto probado.

Valores de la última serie en **mediana / p95 de milisegundos**. La columna de guardado local se mide aparte. El total empieza después de guardar y termina cuando se completa la sincronización. La lectura agrupa las tablas directas y el historial. El resto incluye SQLite y la coordinación del motor. Los percentiles de las etapas no se suman.

|Movimientos|Pagos|Ruta|Guardado|Envío|Lectura|Resto|Total|Mejora p95 total|
|---:|---:|---|---:|---:|---:|---:|---:|---:|
|10.000|0|Anterior|0,193 / 0,239|1,448 / 1,829|4,538 / 6,766|0,835 / 1,077|6,855 / 10,015|—|
|10.000|0|Conjunta|0,197 / 0,246|1,441 / 1,869|1,944 / 2,620|0,790 / 1,031|4,184 / 6,848|31,6 %|
|50.000|100|Anterior|0,187 / 0,306|1,403 / 1,836|4,548 / 7,474|0,836 / 1,057|6,924 / 10,023|—|
|50.000|100|Conjunta|0,188 / 0,274|1,383 / 1,815|2,252 / 3,186|0,786 / 0,998|4,493 / 5,809|42,0 %|
|100.000|100|Anterior|0,193 / 0,236|1,393 / 1,829|4,429 / 7,398|0,860 / 1,130|6,738 / 10,149|—|
|100.000|100|Conjunta|0,193 / 0,264|1,411 / 1,754|2,199 / 3,013|0,799 / 1,021|4,470 / 5,768|43,2 %|
|100.000|10.000|Anterior|0,219 / 0,339|1,608 / 2,272|10,035 / 12,499|2,049 / 2,479|13,769 / 17,075|—|
|100.000|10.000|Conjunta|0,221 / 0,286|1,587 / 2,065|8,324 / 11,005|1,992 / 2,458|11,998 / 14,596|14,5 %|

En la primera serie, antes de agrupar la lectura local de ID, las mejoras del p95 de confirmación fueron 41,0 %, 35,7 %, 32,4 % y 22,2 %, respectivamente. En el escenario con 10.000 pagos el p95 de la parte local de la ruta conjunta pasó de 4,454 a 2,458 ms entre series. El historial todavía incluye los 10.000 identificadores vigentes aunque no haya cambios.

El guardado local usa el mismo código en ambas rutas y ocurre antes de invocar la nueva función. El p95 subió 0,007 ms y 0,028 ms en dos escenarios de la última serie. Estas variaciones impiden certificar la condición de guardado sin regresión. No se midieron red móvil, interfaz ni SQLite nativo de un teléfono.

## Verificación independiente con PostgreSQL 16.15

En un [contenedor local](../../experiments/cloudflare/scale/postgres-memory.test.mjs) con límite de 500 MiB, sin intercambio, red ni datos de usuarios, se prepararon 100.000 movimientos y 10.000 pagos. El cursor devuelve un movimiento pendiente de descarga y ningún pago nuevo. La consulta conserva todos los identificadores del historial. Después de un calentamiento por ruta se alternó el orden de ejecución de 100 pares de consultas dentro de la misma transacción. Se verificó en cada par la igualdad de las respuestas JSON, la fila de movimiento esperada y el conteo de identificadores. Estas cifras miden únicamente tiempo de ejecución en PostgreSQL.

|Serie|Lecturas separadas, mediana / p95 (ms)|Lectura conjunta, mediana / p95 (ms)|
|---|---:|---:|
|Con otra suite activa|8,093 / 8,970|7,510 / 9,041|
|Repetición aislada|7,051 / 8,365|6,611 / 7,344|

La mejora del p95 aislado fue de 12,2 %. En la primera serie empeoró un 0,8 %. Hubo cero discrepancias y cero eventos de agotamiento de memoria. El contenedor de la repetición aislada empleó 172,91 MiB antes y 173,48 MiB al terminar, con un pico acumulado de 180,45 MiB. Ambas consultas comparten un contenedor. Estos datos no permiten atribuir a una ruta un ahorro de RAM ni resolver la alerta de memoria comprometida del proyecto alojado.

## Verificación del cliente

- Pasaron 2.055 pruebas en 269 suites de Jest, 66 escenarios de sincronización con PostgreSQL, 87 pruebas del laboratorio A, 13 de la fase B y cinco de actualización. Se verificaron los tres paquetes compartidos, TypeScript y los enlaces relativos del plan y del informe.
- Las exportaciones locales de iOS y Android finalizaron con los dos indicadores en cero. No se publicó ni instaló una actualización. Las pruebas de fase B utilizaron la copia de desarrollo de la web sin modificarla.
- Se conservan 34 errores del lint general por la regla ausente `import/first` y 420 avisos. La revisión no cambia la configuración de ESLint.
- Las pruebas generales de regresión se ejecutaron también con otras tareas activas. Para las cifras de confirmación se usaron las series por parejas sin otras suites en curso. Los resultados de PostgreSQL nativo distinguen la serie compartida de la aislada.

## Riesgos y pasos siguientes

1. Mantener ambos indicadores apagados y PostgreSQL como escritor. La app instalada sigue usando su versión anterior. Los cambios solo están en la rama de trabajo. Volver a `EXPO_PUBLIC_OFFLINE_PULL_DELTA=0` en una compilación de prueba recupera las consultas separadas. La función original se conserva.
2. Antes de activar la lectura conjunta, cotejar políticas RLS, visibilidad de cada tabla y permisos en un entorno aislado. Si cambia el contrato de `pull_changes`, actualizar también la regla del cursor vacío y repetir la prueba de equivalencia. Medir tiempos con varias tablas modificadas y con sesiones concurrentes.
3. La lectura de los identificadores de pagos aún crece con el historial. Evaluar una comprobación de vigencia que contemple eliminaciones, traslados y cambios de acceso antes de omitir cualquier lista. Validar memoria de los arreglos JSON grandes en iPhone y Android.
4. Comparar con web, ambas redes y dispositivos reales según el [plan de fase B](../PLAN-CLOUDFLARE.md). Mantener 100 repeticiones, 30 % de mejora mínima del p95 en flujos lentos y ausencia de degradación de guardado o errores. Repetir los controles sin conexión y con dos dispositivos. El ensayo no cambia el [presupuesto de referencia](informe.md#presupuesto-mensual).

## Reproducción

Desde la raíz, con dependencias instaladas. Ejecutar cada medición en serie. Para PostgreSQL nativo se necesita un Docker local con cgroup v2 y la imagen `postgres:16-alpine` disponible en caché.

```powershell
node --test experiments/cloudflare/scale/pull-delta.test.mjs
node --test --test-reporter=spec experiments/cloudflare/scale/confirmation.test.mjs
node --test --test-concurrency=1 experiments/cloudflare/scale/postgres-memory.test.mjs
node --test --test-name-pattern="paired incremental" experiments/cloudflare/scale/postgres-memory.test.mjs
```

El ensayo por parejas usa el motor de sincronización real con transporte local instrumentado. Se separa de la [comparación HTTP entre PostgreSQL y D1](medicion-b.md) y de las pruebas de interfaz en teléfonos.
