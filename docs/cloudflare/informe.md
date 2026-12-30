# Informe de viabilidad · DarkMoney en Workers y D1

29 de diciembre de 2026 · Fase A · Código evaluado hasta 7280a4a1 · Windows, Node 26.12.1, Miniflare 5.20261217.1, workerd local y PostgreSQL en PGlite. Datos ficticios y dos almacenes SQLite que representan teléfonos. Sin activar servicios, publicar clientes, cambiar producción ni mover registros reales.

**Decisión.** Pasar a B como ensayo híbrido aislado. Conservar Supabase optimizado como única autoridad financiera y proveedor de identidad, archivos, tareas y funciones. Empezar por lecturas en un entorno de pruebas con datos generados. El ahorro de consultas ya se puede aprovechar en el cliente. Falta medir latencia remota y verificar los efectos secundarios del servidor antes de autorizar escrituras reales.

## Cómo repetirlo

Desde la raíz con dependencias de móvil y web instaladas y DarkMoney en el directorio hermano. En PowerShell se puede usar npm.cmd.

```sh
npm ci --prefix experiments/cloudflare
npm run verify --prefix experiments/cloudflare -- --web
```

[Guía de ejecución](../../experiments/cloudflare/README.md) · [Inventario detallado](inventario.md) · [Diseño de privacidad](privacidad.md) · [Correspondencia de campos](datos.md).

## Resultados y diferencias

El verificador completo con --web terminó con código 0. Pasaron las 82 pruebas del laboratorio, incluidas 66 del motor en D1, además de los 66 escenarios en PostgreSQL, el control de presupuesto y las suites de cliente. Ninguna prueba omitida en los dos adaptadores.

|Prueba|Resultado local|Alcance o diferencia pendiente|
|---|---|---|
|Instalación limpia y piloto inicial|4/4 en el piloto original. Se mantuvo como control.|Compara cuatro campos. La suite nueva amplía el contrato.|
|[Motor móvil original](../../lib/offline/__tests__/sync-engine.e2e.ts) y [adaptador experimental](../../experiments/cloudflare/offline.test.mjs)|66/66 con PostgreSQL y 66/66 con D1, 17 grupos en cada uno, sin omitir casos.|Mismos casos y aserciones. El adaptador traduce preparación y consultas administrativas, simula servidores antiguos y usa las restricciones simplificadas del fixture PG.|
|[Descargas](../../experiments/cloudflare/read.test.mjs)|13 tablas directas y una hija. Eventos solo de escritura. Catálogo de 245 columnas, control de tipos, límites e índices. 2.001 filas con fecha idéntica, corte en página 2 y recuperación completa. Otra prueba con 2.500.|Importes como texto decimal y UTC canónica. La página se limita a 1.000 en el Worker, PG admite hasta 5.000. El motor pide 1.000. No hay una instantánea global entre páginas.|
|[Escritura](../../experiments/cloudflare/write.test.mjs)|Reservas concurrentes en 14 tablas, agotamiento, reinicio, referencias locales, cambio simultáneo, anulación, borrado y conflicto. Se ejercitaron applied, merged, review, noop y rejected.|La revisión optimista serializa escrituras por espacio. Probar contención, latencia y expiración de recibos en B. La operación se vincula también al contenido y espacio, con rechazo si cambia.|
|Atomicidad y reintentos|Fallos SQL en posiciones 1, 2 y 3, rechazo de negocio por exceso, importe discordante, grupo incompleto y operación independiente. Quedaron cero movimientos, eventos y recibos del grupo fallido. Respuesta perdida, reenvío en segundo dispositivo y dos pagos simultáneos sin sobrepago.|[D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/) confirma juntos el cambio y su recibo. Los rechazos de negocio se validan antes del lote. Un error SQL genérico puede señalar todo el grupo. Mantener el límite de 100 operaciones del motor y los grupos de 2 a 10.|
|[Conciliación](../../experiments/cloudflare/finance.test.mjs)|Cero diferencias en los casos probados con PostgreSQL, motor móvil y DarkMoneyShared. Se conservaron 15 movimientos en un espacio y uno en otro tras los reenvíos. Dos meses, dos monedas y cuatro cuentas.|Comparación exacta sin tolerancia. PostgreSQL usa las migraciones del motor y tablas de prueba ampliadas. No se reproducen todos los triggers y vistas de producción.|
|[Acceso](../../experiments/cloudflare/access.test.mjs), cola y privacidad|Siete perfiles, cambio de identidad con bases separadas, sesión caducada, revocación, agregado, adjunto privado, objetivo por titular y recuperación con nuevas claves.|Identidad, archivo y recuperación simulados. Comprobar Auth real, permisos SQL completos, cifrado SQLite, R2 o Storage, copias de seguridad y borrado en dispositivos.|
|Pruebas de móvil y web|Jest móvil 2.009/2.009 en 263 suites, privacidad de v_budget_progress, catálogo de 1.501 filas y 96 pruebas de movimientos correctas. Pasaron los 14 programas de cuentas, panel y paridad mediante smoke.mjs y las 12 suites web.|En web se probaron paridad general, suscripciones, recibos, SQL de divisiones, cola IndexedDB, notificaciones, detección, ingresos recurrentes, presupuestos, catálogos, permisos y resultados de escritura. Los clientes siguen usando sus adaptadores actuales.|
|Verificación del repositorio|typecheck tras cada commit, tres paquetes verificados y git diff --check correcto.|El lint global conserva los 34 errores previos de import/first y 420 advertencias. Jest requirió --forceExit. No se cambiaron pantallas, gestos ni clientes. No se probaron teléfonos reales, binarios ni despliegues.|

### Controles financieros

La prueba independiente compara saldo inicial, entradas, salidas y saldo final de cada cuenta, incluida una tarjeta con saldo negativo. Contrasta los totales de ingresos, gastos y neto del informe en PEN y USD a ambos lados del cierre de febrero en Lima. Incluye una transferencia de 40 PEN a 10 USD con tipo sintético, ajuste, reembolso, gasto anulado, dos partes que forman un recibo de 4 y otro recibo de 8. El presupuesto de 40 alcanza el aviso del 75 %. Los abonos de 15 y 20 dejan pendientes de 85 y 80. La proyección de cuotas, suscripción e ingreso recurrente da 75 de entrada, 33 de salida y 42 netos en ventanas de 7, 15 y 30 días. Son exclusivamente valores de la prueba.

### Fallos observados y comprobación posterior

- En la primera pasada D1 fallaron 2 de 66. Un servidor antiguo omitía la tabla en la descarga pero el simulador enviaba una lista vacía de IDs, con riesgo de eliminar una fila local. Se simula su ausencia también en la reconciliación. Una baja suelta de una ocurrencia de ingreso se aplicaba indebidamente. El Worker solo acepta la llegada agrupada con movimiento y avance del padre. Pasaron los seis casos focalizados y la suite entera.
- Se endureció la coincidencia de un pago con su movimiento y la clave de deduplicación frente a un importe cambiado. También se probó reservar tras borrar el mayor identificador y conservar una tasa de 0,00000001 recibida como número.
- La cola web requería fake-indexeddb. Se instaló solo como dependencia de desarrollo del laboratorio y se expone al proceso de pruebas. Pasaron las seis comprobaciones de cola web.
- Para reproducir las deudas previas ejecutar npm run test:accounts, npm run test:dashboard, npm run test:parity y npm run lint desde móvil. Los tres primeros tropiezan con ESM y Node16 (TS1479, TS2835 y TS2305). El verificador ejecuta las mismas entradas con resolución bundler y tsx. El cuarto requiere corregir la configuración de ESLint por separado.

## Rendimiento y escalabilidad

[Medición local](../../experiments/cloudflare/measure.test.mjs) sobre 2.001 movimientos ficticios. Filas de meta.rows_read y meta.rows_written, incluidas las actualizaciones de índices que cuenta el simulador. Bytes de cuerpos JSON sin cabeceras, compresión ni TLS. El número de sentencias no equivale a viajes de red porque se agrupan en lotes.

|Operación|HTTP|SQL|Filas leídas|Filas escritas|Bytes enviados|Bytes recibidos|
|---|---:|---:|---:|---:|---:|---:|
|Inicial, tres páginas|3|42|5.042|0|2.652|1.103.764|
|Sin cambios, 13 tablas|1|14|14|0|1.187|1.440|
|Hija vacía|1|3|3|0|33|146|
|Reconciliar IDs|1|14|2.002|0|246|9.164|
|Reservar 200 IDs|1|2|5|2|40|1.001|
|Alta de movimiento|1|6|9|15|259|727|
|Repetir el alta|1|3|3|0|259|743|
|Un cambio incremental|1|14|14|0|1.187|2.060|

Sin cambios y sin reposición de IDs, el caso simple suma 2 peticiones, 17 lecturas, 0 escrituras y 2.806 bytes en ambas direcciones. El motor reconcilia al inicio, por rechazo, bajo demanda o al vencer cinco minutos. sync_live_ids recorre el historial y la hija devuelve todos sus IDs en cada página. La validación de pagos recorre los abonos de la obligación. Conviene medir un diario de eliminaciones con marcas de versión, paginar IDs y probar restauración y fallos antes de sustituir este mecanismo. La reserva inicial puede añadir 14 llamadas.

Veinte peticiones sin novedades en grupos de cuatro dieron una mediana local de 14,8 ms y p95 de 16,7 ms en la ejecución final. Son tiempos de pared en localhost con el Worker iniciado. No permiten calcular CPU facturable ni prometer una mejora sobre el p95 histórico de servicio de 17,08 s, que mezcla operaciones y redes distintas.

[Instrumentación de cola](../../experiments/cloudflare/timing.test.mjs) en una ejecución con pérdida de respuesta. Sesión local 0,11 ms, guardar en SQLite 0,67 ms, proyectar saldo pendiente 0,18 ms, ciclo sin confirmación 23,02 ms, reintento 24,01 ms y proyección confirmada 0,14 ms. Siete solicitudes y 58 sentencias en los dos ciclos. Se adelantó el reloj para pasar la espera. El saldo visible se mantuvo y solo quedó una escritura. La proyección termina antes del dibujo nativo. En el [lector de catálogos](inventario.md) las peticiones bajaron de 12 a 5 y los bytes de 1.320.579 a 613.976 en la carga grande.

## Presupuesto mensual

[Modelo ejecutable](../../experiments/cloudflare/cost.test.mjs) en dólares antes de impuestos. La referencia es una proyección de volumen, no un registro mensual. Se utilizan solo magnitudes agregadas de la línea base anterior al piloto. Una ventana de 24 horas puede no ser representativa.

- [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) parte de US$5 por cuenta con 10 millones de solicitudes y 30 millones de ms de CPU mensuales. El exceso cuesta US$0,30 y US$0,02 por millón respectivamente. [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) deshabilitado en el modelo. Contadores locales sin datos privados. Al habilitar registros, trazas o exportación hay que cotizarlos.
- [D1](https://developers.cloudflare.com/d1/platform/pricing/) incluye 25.000 millones de filas leídas, 50 millones escritas y 5 GB. Excesos de US$0,001 por millón de lecturas, US$1 por millón de escrituras y US$0,75 por GB-mes. Se reserva 4 veces el tamaño de referencia de 38 MB para índices y recibos. Comprobar crecimiento efectivo y compactación. Se considera [Time Travel de 30 días](https://developers.cloudflare.com/d1/platform/limits/) en el plan pagado.
- [R2 Standard](https://developers.cloudflare.com/r2/pricing/) para simulación de archivos y copias, con 10 GB-mes, un millón de operaciones A y diez millones B incluidos. Se usan US$0,0185/GB-mes para una contratación nueva a partir del 1 de enero de 2027, redondeo a la siguiente unidad y US$4,50 y US$0,36 por millón adicional de operaciones A y B. La tarifa anterior es US$0,015/GB-mes. No se creó ningún depósito.
- [Supabase Free](https://supabase.com/pricing) permanece a US$0 solo si la organización sigue dentro de sus cuotas. No se supone una actualización de plan ni se altera DarkFit. La oferta gratuita distingue los 500 MB de base y 500 MB de RAM compartida. No hay diagnóstico de saturación de RAM a partir del tamaño de los registros. Mantener el libro completo en PostgreSQL mantendría sus límites.
- Se modelan 327 ciclos equivalentes al día por 30 días y 108 altas diarias como aproximación conservadora a las llamadas distintas de GET. Cada ciclo incluye descarga y consulta de hija vacía. Uno de cada diez añade IDs completos. Escalan tanto usuarios como historial de referencia de 2.001 filas. Hay 125 ejecuciones programadas (cuatro diarias más cinco ejecuciones de la tarea semanal en el mes) y 30 respaldos. Se reserva una lectura del historial por tarea o respaldo. CPU supuesta de 20 ms por invocación más 500 ms por tarea o copia. Si estas tareas siguen en Supabase, es un margen para el futuro Worker.
- Se suponen 30 copias lógicas de 38 MB cada una y 0,7 MB de archivos por unidad de escala. Una operación A por alta y por copia, una B por ciclo y por verificación de copia. El modelo considera un solo conjunto de copias. No incluye una segunda copia independiente fuera del proveedor. La cuota compartida con otras aplicaciones, copias físicas mayores, historiales de hijos, reintentos y tareas intensivas pueden cambiar el resultado.

|Escenario|Solicitudes|CPU ms|Filas leídas|Filas escritas|D1 GB|R2 GB-mes|A / B|Total mensual|
|---|---:|---:|---:|---:|---:|---:|---:|---:|
|Referencia|23.996|557.420|2.470.047|48.600|0,152|1,141|3.270 / 9.840|US$5,00|
|Doble|47.837|1.034.240|8.866.056|97.200|0,304|2,281|6.510 / 19.650|US$5,00|
|Diez veces|238.565|4.848.800|201.368.760|486.000|1,520|11,407|32.430 / 98.130|US$5,04|

El último escenario supera R2 en dos unidades facturables al redondear. Correo, IA, pagos, impuestos, monitorización externa y almacenamiento fuera del proveedor se presupuestan aparte con sus contratos. Las pruebas locales no generaron consumo facturable en Cloudflare. Para quien hoy está en Supabase Free, añadir Workers Paid incrementaría el gasto fijo.

## Decisión para B

|Opción|Ventaja|Riesgo y condición|
|---|---|---|
|Supabase optimizado|Conserva RLS, automatizaciones y las funciones actuales.|Medir el lector compartido y las consultas lentas en la misma carga antes de atribuir retrasos a memoria.|
|Ensayo híbrido recomendado|Probar un Worker de lectura con D1 sintética, Auth de pruebas y una referencia PG sin doble escritura.|Requiere comprobar renovación y revocación, sincronización, coste operativo y latencia desde móvil y web.|
|Sustitución completa|Permite evaluar otra distribución por espacio.|Aplazar hasta cubrir triggers, contratos, archivos, restauración y reversión. La identidad simulada no permite aprobar un despliegue.|

1. Comparar una misma versión optimizada de ambos clientes y los mismos datos generados en dispositivos reales, red estable e intermitente. Registrar p50, p95, errores, memoria, espera de sesión, consultas, cola y primer render utilizable. Revisar CPU y filas facturadas con alertas antes de habilitar gasto.
2. Cotejar las 135 políticas, las de Storage y cada efecto de los 37 triggers. Dar prioridad a pagos parciales, interés, ajustes, conciliación de notificaciones, suscripciones y fechas de vencimiento. El guardián local de sobrepago reproduce el fixture simple de principal menos pagos. Debe validarse el cálculo completo de ajustes e intereses antes de migrar. No permitir que una tarea escriba en dos libros.
3. Probar límites de volumen, cambios durante la paginación, IDs vivos incrementales, acceso revocado con pendientes y retención máxima de la cola. Exigir cero diferencias monetarias, duplicados, pérdidas o lecturas indebidas. El piloto no comprueba que una instalación existente tenga todos los datos correctos.
4. Ensayar con datos ficticios respaldo cifrado, restauración selectiva, borrado verificable y vuelta a PostgreSQL después de escribir en D1. Antes de decidir el corte, exigir paridad web y móvil, pruebas en teléfono y mejora reproducible frente al control optimizado.

La fase B queda sin iniciar.
