# Confirmación de un gasto con cambios simultáneos

1 de enero de 2027 · [Fase B2](../PLAN-CLOUDFLARE.md) · [Conciliación periódica](conciliacion-periodica.md)

**Mantener PostgreSQL como único escritor.** La variante experimental de D1 redujo las filas leídas un 50,48 % y la descarga un 43,16 % al dar el mismo peso a los tres escenarios. El p95 de confirmación no alcanzó la mejora del 30 % frente a PGlite. Las opciones quedan desactivadas por defecto. La aplicación distribuida y Supabase no cambiaron.

## Comparación

Se repitió dos veces el [ensayo local](../../experiments/cloudflare/scale/confirmation-probe.test.mjs) con bases nuevas. Cada serie inicializó PGlite y dos instancias D1 de Miniflare con 100.000 movimientos y 10.000 pagos ficticios por espacio de prueba, más registros de otro espacio. Cada cliente usó el mismo motor de sincronización y una copia SQLite independiente. Se rotó el orden de los tres clientes en cada iteración. Se reservaron los IDs antes de medir.

- **Mixto.** Se confirmaron 100 gastos. Al confirmar el gasto 51 se editó un pago y se eliminó otro.
- **Cuenta.** Se cambió el nombre de una cuenta antes de cada uno de los siguientes 100 gastos.
- **Pago.** Se modificó el importe de un pago antes de cada uno de los últimos 100 gastos.

El control D1 utilizó el protocolo anterior con intervalos y cambios parciales. D1 agrupado añadió la lectura conjunta y la respuesta compacta. PGlite usó las políticas y el plan de la [prueba anterior](conciliacion-periodica.md), con el mismo formato compacto de respuesta que D1 agrupado. D1 confirmó la escritura y obtuvo los cambios en un solo lote. El adaptador local de PGlite hizo dos llamadas consecutivas dentro de la misma petición HTTP.

Las tablas muestran mediana / p95 en milisegundos, con 100 observaciones por fila. El guardado mide la creación en SQLite. La confirmación mide `syncNow` hasta terminar la aplicación de los cambios. La columna HTTP incluye transporte local y decodificación y forma parte de la confirmación. Cada clave se volvió a guardar antes de confirmar para comprobar la deduplicación, fuera del cronómetro. Los bytes corresponden al total de los cuerpos JSON en UTF-8 de cada fila, sin cabeceras ni compresión de red.

### Primera serie

|Escenario|Motor|Guardado local|Confirmación|HTTP local|Envío (B)|Descarga (B)|Filas D1 leídas|
|---|---|---:|---:|---:|---:|---:|---:|
|Mixto|PGlite|0,229 / 0,353|8,927 / 12,751|7,516 / 11,391|185.048|161.232|—|
|Mixto|D1 anterior|0,234 / 0,340|11,850 / 19,005|10,460 / 17,375|179.575|300.555|15.776|
|Mixto|D1 agrupado|0,229 / 0,351|12,103 / 17,781|10,800 / 16,070|182.375|158.575|6.475|
|Cuenta|PGlite|0,241 / 0,410|9,216 / 10,583|7,828 / 9,077|185.364|187.491|—|
|Cuenta|D1 anterior|0,238 / 0,413|11,567 / 15,776|10,146 / 14,352|179.980|344.150|15.700|
|Cuenta|D1 agrupado|0,256 / 0,415|11,806 / 17,407|10,331 / 16,087|182.780|203.470|6.500|
|Pago|PGlite|0,249 / 0,378|10,409 / 14,014|8,833 / 11,835|185.419|200.810|—|
|Pago|D1 anterior|0,243 / 0,375|11,880 / 17,538|10,189 / 16,163|179.980|340.160|23.600|
|Pago|D1 agrupado|0,244 / 0,472|11,869 / 15,064|10,375 / 13,295|182.780|197.780|14.300|

### Segunda serie

|Escenario|Motor|Guardado local|Confirmación|HTTP local|Envío (B)|Descarga (B)|Filas D1 leídas|
|---|---|---:|---:|---:|---:|---:|---:|
|Mixto|PGlite|0,244 / 0,413|9,327 / 15,665|7,893 / 14,519|185.089|161.245|—|
|Mixto|D1 anterior|0,247 / 0,382|12,290 / 14,952|10,810 / 13,254|179.575|300.555|15.776|
|Mixto|D1 agrupado|0,237 / 0,390|12,612 / 16,478|11,165 / 14,672|182.375|158.575|6.475|
|Cuenta|PGlite|0,244 / 0,418|9,610 / 14,550|8,103 / 12,022|185.464|187.510|—|
|Cuenta|D1 anterior|0,259 / 0,460|12,102 / 14,939|10,592 / 13,354|179.980|344.150|15.700|
|Cuenta|D1 agrupado|0,254 / 0,516|12,112 / 14,744|10,552 / 13,197|182.780|203.470|6.500|
|Pago|PGlite|0,243 / 0,418|10,635 / 12,286|8,988 / 10,541|185.460|200.819|—|
|Pago|D1 anterior|0,246 / 0,414|12,025 / 16,446|10,351 / 13,834|179.980|340.160|23.600|
|Pago|D1 agrupado|0,230 / 0,449|11,904 / 14,549|10,332 / 13,096|182.780|197.780|14.300|

El p95 de D1 agrupado frente al D1 anterior mejoró un 14,11 % y un 11,53 % al cambiar un pago. En el escenario mixto mejoró un 6,44 % en la primera serie y empeoró un 10,21 % en la segunda. Al cambiar la cuenta empeoró un 10,34 % en la primera y mejoró un 1,31 % en la segunda. Las medianas de confirmación de D1 siguieron cerca de los 12 ms.

Para cumplir el objetivo acordado en el escenario mixto se necesitaba un p95 máximo de 8,926 y 10,966 ms, respectivamente, frente a los 17,781 y 16,478 ms obtenidos. El p95 del guardado local de D1 agrupado también superó al de PGlite en Cuenta y Pago en ambas series. Esta parte se ejecuta con el mismo código antes de contactar al servidor. La variación observada impide certificar la ausencia de regresiones en equipos reales.

## Trabajo del servidor y tráfico

Totales por cada serie de 300 confirmaciones de D1. Los contadores se repitieron en ambas series. Las escrituras y las lecturas corresponden a los contadores del lote de confirmación, sin la preparación de los datos ni los cambios externos usados como estímulo.

|Medida|D1 anterior|D1 agrupado|
|---|---:|---:|
|Peticiones HTTP|300|300|
|Lotes D1|300|300|
|Sentencias SQL|6.300|3.300|
|Filas leídas|55.076|27.275|
|Filas escritas|4.500|4.500|
|Bytes enviados|539.535|547.935|
|Bytes recibidos|984.865|559.825|

Solicitar el formato compacto añadió 28 bytes a cada petición. El total de envío y descarga bajó de 1.524.400 a 1.107.760 bytes. El ensayo local tuvo un coste adicional de US$0. Con la misma mezcla, 100.000 confirmaciones al mes representarían alrededor de 9,09 millones de lecturas y 1,5 millones de escrituras en la variante agrupada. Esta proyección excluye arranque, conciliaciones, reservas, CPU real, archivos, copias e impuestos. El ahorro de lecturas no implica la misma reducción de la factura. Revisar el [modelo de coste de la fase A](informe.md) antes de asumir el objetivo mensual de US$5.

## Cambios y pruebas de seguridad

1. Se descartó la primera variante de cinco sentencias de `fbd46e6b` y `48975bd5`. Si detectaba otra novedad, necesitaba una segunda petición. Al cambiar la cuenta en cada confirmación el p95 subió de 15,290 a 22,719 ms y al editar un pago pasó de 17,908 a 26,968 ms. Son cifras del ensayo preliminar y no se mezclan con las dos series finales.
2. En el [Worker experimental](../../experiments/cloudflare/read.mjs), `combinedPages` agrupa las 13 tablas directas en tres consultas. El primer intento con 13 ramas falló en Miniflare. La variante final respeta el [límite de cinco términos por sentencia compuesta en D1](https://developers.cloudflare.com/d1/platform/limits/). Conserva los filtros de espacio y usuario, el límite por tabla y el orden por fecha e ID. La lista de columnas procede del catálogo. Las páginas y los importes pasan por los validadores existentes.
3. Las [pruebas de lectura](../../experiments/cloudflare/read.test.mjs) compararon las 13 tablas con una descarga ordinaria, en orden inverso, con valores nulos, JSON, cuatro decimales y paginación. Separar las filas de la última marca de tiempo y las posteriores evitó releer un grupo entero. Con 10.000 movimientos empatados, el [caso de prueba](../../experiments/cloudflare/phase-b/attached.test.mjs) exigió menos de 100 lecturas en cada lote, comprobó los dos últimos IDs, el siguiente registro visible y la página vacía. El registro de otro espacio quedó excluido.
4. El [formato de confirmación](../../experiments/cloudflare/confirmation.mjs) agrupa páginas vacías que tienen exactamente el mismo cursor. Reutiliza la fila del recibo solo cuando es idéntica a la fila de cambios de esa respuesta. Los reenvíos y rechazos conservan el formato anterior. El cliente valida espacio, operación, tabla y presencia de todas las páginas y reconstruye objetos independientes. Las [pruebas del formato](../../experiments/cloudflare/confirmation.test.mjs) cubren alteraciones, retrocesos, tablas duplicadas, respuesta anterior y un céntimo de diferencia. Para desactivar esta opción basta omitir `compactConfirm` en el transporte HTTP local.
5. Se probaron claves repetidas, acceso retirado, metas de otro usuario, pérdida de respuesta, reintento y confirmación posterior sin duplicar el gasto. En las series medidas hubo 1.800 confirmaciones entre los tres clientes, con cero errores, reintentos, rechazos o conflictos. Se verificaron saldos tras cada escenario y, al final de cada serie, 100.300 movimientos y 9.999 pagos por copia contra PostgreSQL. Coincidieron los importes, las fechas y los campos comparados, sin pérdidas imprevistas ni duplicados.

## Verificación y siguiente paso

Pasaron las 103 pruebas de A, las 33 de B, las 66 de sincronización con PostgreSQL, la prueba de presupuestos y los controles de catálogos, movimientos, panel y paridad entre clientes. En B se verificaron GoTrue con correo local, la retirada de permisos, el retorno a PostgreSQL y la restauración de dos espacios con 15 tablas y archivos. La validación general se ejecutó al terminar ambas series de rendimiento. No se hicieron despliegues ni se accedió a producción.

Pasaron las cuatro pruebas adicionales de historial y colas de Chrome y Edge, con dos pestañas, reapertura y pérdida de confirmación. También pasaron TypeScript y `git diff --check`. ESLint mantuvo 34 errores previos por la regla `import/first` ausente y 420 advertencias. No se registraron incidencias en los archivos modificados. No se detectaron teléfonos conectados. La interfaz completa, el cifrado del binario y las pruebas físicas siguen pendientes.

Antes de plantear un cambio de escritor, medir con datos ficticios desde iPhone, Android y web el tiempo hasta mostrar el gasto y el tiempo hasta recibir la confirmación. Separar el tiempo de red, la ejecución del Worker, la espera de D1 y la aplicación en SQLite. La columna HTTP local incluye la mayor parte del tiempo, pero no permite distinguir esas causas. No se midió la RAM real de Supabase ni se trasladaron datos reales.

El [ensayo posterior de latencia y reconexión](latencia-y-reconexion.md) separa estas mediciones en el laboratorio y comprueba la recuperación de diez movimientos pendientes.

## Reproducción

Desde la raíz con las [dependencias de laboratorio](../../experiments/cloudflare/README.md) y una terminal temporal sin credenciales. Ejecutar las dos mediciones consecutivas sin otras pruebas simultáneas. B requiere la copia web de pruebas y Docker local con las imágenes del laboratorio ya descargadas.

```powershell
$env:CI = '1'
$env:EXPO_NO_DOTENV = '1'
$env:EXPO_PUBLIC_SUPABASE_URL = ''
$env:EXPO_PUBLIC_SUPABASE_ANON_KEY = ''
node --test --test-concurrency=1 experiments/cloudflare/confirmation.test.mjs experiments/cloudflare/read.test.mjs experiments/cloudflare/phase-b/attached.test.mjs
node --test experiments/cloudflare/scale/confirmation-probe.test.mjs
node --test experiments/cloudflare/scale/confirmation-probe.test.mjs
node --test --test-concurrency=1 experiments/cloudflare/scale/history-versions.test.mjs experiments/cloudflare/scale/browser-queue.test.mjs
npm.cmd run verify --prefix experiments/cloudflare
npm.cmd run test:b --prefix experiments/cloudflare
npm.cmd run typecheck
npm.cmd run lint
git diff --check
```
