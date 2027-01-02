# Lectura conjunta al confirmar un movimiento

**1 de enero de 2027.** La variante del Worker redujo el consumo de D1 en el escenario medido. Se mantiene desactivada por defecto porque la mejora de latencia fue irregular. La aplicación continúa con su servicio actual. No se accedió a datos de producción.

## Qué cambia

La [ruta anterior](confirmacion-agrupada.md) ya registraba el gasto y leía los cambios en una transacción de D1. La [variante local](../../experiments/cloudflare/read.mjs) conserva esa transacción y sus cuatro sentencias de escritura y comprobación. En una confirmación con versión del historial y cambios parciales habilitados, sustituye las siete sentencias de lectura por una. Los clientes siguen recibiendo el mismo formato de respuesta.

- La consulta comprueba la membresía del usuario al ejecutarse y limita cada tabla al espacio solicitado. Las metas personales incluyen el identificador del usuario autenticado. El número de parámetros está acotado y solo se usan nombres de tablas y columnas del catálogo.
- Para un historial sin cambios se devuelve la versión vigente. Si solo falta el último evento, se procesa directamente. Para cambios anteriores se recorre la ventana de hasta 16 eventos. Si se perdió esa ventana, se devuelven los identificadores vigentes y la página de pagos correspondiente. Las filas se devuelven individualmente para evitar concentrar el historial en una celda.
- Los resultados se ordenan por fecha e identificador antes de construir las páginas. El cliente conserva los cursores, la confirmación por recibo y la conciliación de bajas. Si falta la versión, se han desactivado los cambios parciales o el límite de página es inferior a 16, se conserva la lectura anterior.

## Medición con cambios concurrentes

Se repitió el [ensayo en SQLite](../../experiments/cloudflare/scale/confirmation-probe.test.mjs) dos veces con bases nuevas y datos ficticios. Se rotó el orden de PGlite y las dos instancias D1 de Miniflare por HTTP local. Cada combinación de cliente y escenario se midió 100 veces por serie. El guardado local termina antes de iniciar la confirmación. La reserva de IDs, la carga inicial y los cambios que provoca el ensayo quedan fuera del tiempo medido.

El escenario mixto incorpora la edición y la baja de dos pagos distintos al confirmar el gasto 51. En «Cuenta» se renombra una cuenta en cada iteración. En «Pago» se cambia un importe en cada iteración. Los tres clientes usan el mismo motor móvil en Node y copias independientes de SQLite.

| Consumo de D1 por serie | Anterior | Conjunto | Reducción |
|---|---:|---:|---:|
| Lecturas en mixto | 6.475 | 4.532 | 30,01 % |
| Lecturas en cuenta | 6.500 | 4.700 | 27,69 % |
| Lecturas en pago | 14.300 | 4.800 | 66,43 % |
| Total de filas leídas | 27.275 | 14.032 | 48,55 % |
| Sentencias SQL | 3.300 | 1.500 | 54,55 % |
| Filas escritas | 4.500 | 4.500 | 0 % |
| Peticiones HTTP / lotes D1 | 300 / 300 | 300 / 300 | 0 % |

En cada serie se enviaron 547.935 bytes y se recibieron 559.825 en cada variante D1. También coincidieron los totales de ambas rutas por escenario. Estas cifras solo cubren la confirmación. Las dos primeras versiones de la consulta ahorraban sentencias, pero aumentaban las lecturas en el caso mixto. La versión medida en la tabla verifica la pertenencia al espacio una vez para el conjunto de páginas y limita cada consulta por sus propios parámetros.

Cada fila de tiempos indica **mediana / p95 en ms**. La columna HTTP forma parte de la confirmación. Cada percentil se calcula por separado.

### Primera serie

| Escenario | Motor | Guardado local | Confirmación | HTTP |
|---|---|---:|---:|---:|
| Mixto | PGlite | 0,168 / 0,233 | 6,392 / 11,088 | 5,431 / 10,204 |
| Mixto | D1 anterior | 0,163 / 0,222 | 8,976 / 10,650 | 8,000 / 9,579 |
| Mixto | D1 conjunto | 0,163 / 0,252 | 8,998 / 10,401 | 8,074 / 9,408 |
| Cuenta | PGlite | 0,186 / 0,324 | 6,704 / 10,372 | 5,731 / 9,272 |
| Cuenta | D1 anterior | 0,168 / 0,297 | 8,931 / 10,235 | 7,967 / 9,105 |
| Cuenta | D1 conjunto | 0,168 / 0,316 | 8,837 / 11,236 | 7,816 / 9,814 |
| Pago | PGlite | 0,164 / 0,303 | 7,248 / 8,722 | 6,165 / 7,441 |
| Pago | D1 anterior | 0,173 / 0,311 | 9,290 / 11,629 | 8,171 / 10,446 |
| Pago | D1 conjunto | 0,179 / 0,312 | 9,105 / 11,351 | 7,960 / 10,084 |

### Segunda serie

| Escenario | Motor | Guardado local | Confirmación | HTTP |
|---|---|---:|---:|---:|
| Mixto | PGlite | 0,159 / 0,218 | 5,995 / 8,249 | 5,103 / 7,054 |
| Mixto | D1 anterior | 0,155 / 0,201 | 9,214 / 10,576 | 8,265 / 9,530 |
| Mixto | D1 conjunto | 0,155 / 0,249 | 9,203 / 12,404 | 8,292 / 11,494 |
| Cuenta | PGlite | 0,169 / 0,313 | 6,403 / 7,811 | 5,442 / 6,439 |
| Cuenta | D1 anterior | 0,161 / 0,321 | 8,853 / 9,897 | 7,852 / 8,907 |
| Cuenta | D1 conjunto | 0,168 / 0,307 | 8,642 / 10,536 | 7,684 / 9,290 |
| Pago | PGlite | 0,166 / 0,331 | 7,250 / 7,969 | 6,069 / 6,839 |
| Pago | D1 anterior | 0,158 / 0,323 | 8,872 / 12,140 | 7,812 / 11,103 |
| Pago | D1 conjunto | 0,165 / 0,282 | 8,686 / 10,236 | 7,610 / 9,095 |

En ambas series mejoró el p95 de D1 al cambiar un pago y empeoró al modificar una cuenta. En el caso mixto el p95 pasó de 10,650 a 10,401 ms en la primera serie y de 10,576 a 12,404 ms en la segunda. El guardado local mantuvo el mismo código con pequeñas variaciones de tiempo. No se cumple el objetivo de mejorar al menos un 30 % el p95 frente a PostgreSQL sin deteriorar el guardado.

## Confirmaciones individuales en móvil y web

El [perfil de latencia](../../experiments/cloudflare/scale/confirmation-latency.test.mjs) alternó los tres motores con los mismos 100 gastos por cliente y motor, en otra serie con bases nuevas. «Espera BD» es el tiempo incluido en la confirmación mientras el servicio local espera las llamadas al motor. Las cifras no representan tiempo facturable de CPU. Se mantienen las [limitaciones del perfil](latencia-y-reconexion.md). El cliente móvil utiliza SQLite en Node. Chrome y Edge ejecutan la cola IndexedDB de la copia web en páginas aisladas, con un adaptador al servicio local.

| Cliente | Motor | Guardado local | Confirmación | Espera BD |
|---|---|---:|---:|---:|
| SQLite | PGlite | 0,170 / 0,265 | 6,340 / 7,169 | 4,642 / 5,194 |
| SQLite | D1 anterior | 0,166 / 0,225 | 8,965 / 12,947 | 5,000 / 6,000 |
| SQLite | D1 conjunto | 0,165 / 0,246 | 8,891 / 10,301 | 5,000 / 6,000 |
| Chrome | PGlite | 0,400 / 0,600 | 7,700 / 9,500 | 4,724 / 5,940 |
| Chrome | D1 anterior | 0,400 / 0,500 | 9,800 / 13,000 | 5,000 / 7,000 |
| Chrome | D1 conjunto | 0,400 / 0,500 | 9,700 / 13,300 | 5,000 / 7,000 |
| Edge | PGlite | 0,350 / 0,500 | 7,600 / 8,400 | 4,604 / 5,168 |
| Edge | D1 anterior | 0,400 / 0,600 | 9,800 / 12,300 | 5,000 / 7,000 |
| Edge | D1 conjunto | 0,300 / 0,600 | 9,900 / 12,300 | 5,000 / 7,000 |

En SQLite el p95 de confirmación de D1 bajó de 12,947 a 10,301 ms. En Chrome subió de 13,0 a 13,3 ms y en Edge se mantuvo en 12,3 ms. PGlite siguió siendo más rápido en los tres clientes. La mediana de espera de D1 se mantuvo en 5 ms en ambas rutas.

## Integridad, riesgos y decisión

- La comparación principal comprende 1.800 confirmaciones en dos series y 900 del perfil de tres clientes. Se excluyen los ensayos exploratorios y la repetición de la referencia previa de 21 sentencias. En cada serie y motor se partió de 100.000 movimientos y 10.000 pagos ficticios más registros de otro espacio. Se comprobaron importes, estados, fechas, referencias y saldos contra PostgreSQL, sin rechazos, duplicados ni pérdidas. Se verificaron las colas vacías. Las series con cambios externos terminaron con 100.300 movimientos y 9.999 pagos por base, tras una baja intencionada. En el perfil quedaron 100.300 movimientos y 10.000 pagos.
- Los [casos de aislamiento y recuperación](../../experiments/cloudflare/phase-b/attached.test.mjs) comprueban permisos retirados entre preparación y ejecución, metas privadas, reenvío tras perder la respuesta, cursores inválidos, 10.000 marcas de tiempo iguales, pagos repetidos y eliminados y el regreso a la paginación completa tras 20 cambios. La [prueba de catálogo](../../experiments/cloudflare/read.test.mjs) compara las páginas con todas las tablas pobladas y en orden inverso.
- El laboratorio tuvo un coste adicional de US$0. Con esta mezcla de casos, 100.000 confirmaciones al mes equivaldrían a unos 4,68 millones de lecturas y 1,50 millones de escrituras, frente a 9,09 y 1,50 millones con la opción anterior. Las lecturas no se traducen directamente en ahorro monetario. El [presupuesto mensual de US$5](informe.md) sigue pendiente de comprobar con consumo de CPU, arranques, conciliaciones, almacenamiento, archivos y copias.
- Mantener `singleRead` desactivado. La consulta conjunta es más compleja y la latencia de las colas locales no justifica su activación por sí sola. Antes de usarla fuera del laboratorio queda verificar sus límites y su coste real de ejecución con la configuración de D1 elegida. Antes de decidir, comparar ambos motores en la [prueba física](../OFFLINE_DEVICE_TEST.md), verificar el cifrado en el binario y medir latencia de red y carga realista de forma separada. No se ha cambiado el servicio que recibe escrituras ni se ha medido el consumo de RAM de la instancia real.

## Validación y reproducción

Pasaron las 108 pruebas de A, las 40 de B y las 66 del motor sin conexión con PostgreSQL, las comprobaciones de presupuestos, catálogos, movimientos y panel, y cinco pruebas adicionales de historial, colas en Chrome y Edge y PostgreSQL 16 aislado. También se repitieron 23 comprobaciones específicas de lectura, confirmación y recuperación ya cubiertas por A y B. Se verificaron la autenticación y revocación con GoTrue local y la restauración de dos espacios con quince tablas y archivos. Los tiempos de las tablas de este informe usan PostgreSQL en PGlite y D1 en Miniflare.

TypeScript y `git diff --check` pasaron. ESLint mantiene los 34 errores previos por la regla `import/first` ausente y 420 advertencias, sin incidencias en los archivos del laboratorio. No se probaron dispositivos físicos. No se desplegó ni se contrató ningún servicio.

Seguir los [requisitos del laboratorio](../../experiments/cloudflare/README.md). Ejecutar en PowerShell desde la raíz, sin credenciales. Realizar las mediciones de una en una y sin procesos de validación en paralelo. El primer comando de escala reproduce la primera serie. El segundo incluye el control anterior y la segunda serie. Docker local requiere las imágenes ya disponibles en caché.

```powershell
$env:CI = '1'
$env:EXPO_NO_DOTENV = '1'
$env:EXPO_PUBLIC_SUPABASE_URL = ''
$env:EXPO_PUBLIC_SUPABASE_ANON_KEY = ''
node --test --test-name-pattern="single vs combined" experiments/cloudflare/scale/confirmation-probe.test.mjs
node --test experiments/cloudflare/scale/confirmation-probe.test.mjs
node --test experiments/cloudflare/scale/confirmation-latency.test.mjs
node --test --test-concurrency=1 experiments/cloudflare/read.test.mjs experiments/cloudflare/confirmation.test.mjs experiments/cloudflare/phase-b/attached.test.mjs
node --test --test-concurrency=1 experiments/cloudflare/scale/reconciliation-postgres.test.mjs experiments/cloudflare/scale/history-versions.test.mjs experiments/cloudflare/scale/browser-queue.test.mjs
npm.cmd run verify --prefix experiments/cloudflare
npm.cmd run test:b --prefix experiments/cloudflare
npm.cmd run typecheck
npm.cmd run lint
git diff --check
```
