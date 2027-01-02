# DarkMoney · Plan de evaluación y migración a Cloudflare

**Objetivo.** Mejorar la velocidad y la privacidad de DarkMoney móvil y web con un presupuesto objetivo de US$5 mensuales de infraestructura. Conservar saldos, permisos, archivos, sesiones y cambios pendientes de sincronizar. Comparar con Supabase ya optimizado antes de decidir qué mover.

## Primer objetivo para Codex

```text
/goal Completa los bloques A1 a A5 de docs/PLAN-CLOUDFLARE.md en DarkMoneyApp. Empieza por reproducir el piloto existente. Implementa y prueba localmente la sincronización de lectura y escritura con Workers y D1 frente a PostgreSQL, con datos ficticios, varios usuarios y dos dispositivos. Demuestra aislamiento, importes exactos, reintentos sin duplicados y pagos atómicos. Deja pruebas repetibles, resultados, riesgos pendientes y una recomendación sobre pasar al entorno de pruebas. Actualiza las casillas con evidencia, sigue AGENTS.md y conserva el trabajo previo. No contrates servicios, publiques actualizaciones, muevas datos reales ni cambies producción. Si una operación no se puede reproducir con garantías, documenta el caso mínimo que falla y sigue con el resto de las pruebas independientes.
```

El primer objetivo termina con una decisión técnica sobre el piloto. Los bloques B y C describen el trabajo posterior. Mantener separados los resultados locales, los de un entorno remoto de pruebas y los de producción. Una casilla se cierra con evidencia reproducible. Registrar fecha, versión, entorno, resultado y enlace al test o informe. Conservar los datos personales, credenciales y respaldos fuera de Git.

## Punto de partida · 29 de diciembre de 2026

- [x] Corregir `v_budget_progress` en producción. En `bcc07c9f` se restauró la seguridad por usuario y se retiró el acceso anónimo. El asesor de Supabase dejó de reportar la alerta crítica. [Prueba de aislamiento](../supabase/tests/budget-progress.test.mjs).
- [x] Compartir una lectura paginada entre los historiales de categorías, suscripciones y contactos en `49842d84`. Se conservan consultas adicionales para completar pagos divididos. La optimización móvil sigue pendiente de publicación y medición.
- [x] Ejecutar el [piloto local](../experiments/cloudflare/README.md) de `0fffd34e`. Coincidieron cuatro campos de 2.001 movimientos sintéticos en tres páginas. Se comprobaron también la página vacía, un cambio tardío y la retirada de acceso. La identidad es simulada.
- [x] Registrar el diagnóstico inicial. En una ventana de 24 horas hubo 327 peticiones REST y 14 cancelaciones por tiempo de espera en PostgreSQL. La mediana del tiempo de servicio fue de 2,24 s y el percentil 95 de 17,08 s. Estos datos mezclan operaciones y excluyen parte del recorrido hasta el teléfono. Queda por comprobar la causa, incluida la posible presión de memoria.

## A · Viabilidad local con datos ficticios

### A1. Reproducir y definir qué se compara

29-12-2026 · [Entorno, inventario, línea base y mediciones](cloudflare/inventario.md).

- [x] Correr los comandos de referencia al final del documento. Registrar fallos previos, versión de Node, commit y configuración del simulador. Repetir el piloto desde una instalación limpia.
- [x] Inventariar dependencias de `DarkMoneyApp`, la web `../DarkMoney` y `../DarkMoneyShared`. Identificar consultas directas, funciones remotas, archivos, sesiones, tareas programadas y procesos que escriben con la app cerrada.
- [x] Preparar una matriz por recurso con operación, cliente, origen actual, permisos, regla de negocio, destino propuesto y prueba. Reconciliar el inventario observado de 50 tablas públicas, 9 vistas, 44 funciones SQL propias, 37 triggers, 135 políticas públicas, 46 Edge Functions, 5 tareas programadas y 2 depósitos de archivos. Clasificar cada pieza como conservar, adaptar, sustituir o retirar.
- [x] Reproducir la carga actual con datos generados de forma determinista. Incluir espacios personales y compartidos, usuarios sin acceso, historiales pequeños y grandes, cuentas en distintas monedas y datos incompletos válidos.
- [x] Instrumentar por separado la espera de sesión, cola local, solicitudes, consultas, reintentos y actualización de pantalla. Medir cuántas peticiones y bytes se ahorran con `49842d84`. Evitar guardar descripciones, importes personales, tokens o cuerpos de petición.

### A2. Diseño y privacidad

29-12-2026 · [Matriz, retención, arquitectura y límites del ensayo](cloudflare/privacidad.md). Pruebas de autorización y sobres de claves en access.test.mjs.

- [x] Definir qué datos deben quedar en el dispositivo, cuáles se sincronizan y cuáles necesitan procesar el servidor, los proveedores de IA y los servicios de correo. Documentar exposición, retención y eliminación por flujo.
- [x] Comparar D1 compartida y partición por espacio. Estimar capacidad, concurrencia, incorporación y expulsión de miembros, acceso compartido y restauración. Identificar qué componentes conviene mantener en Supabase.
- [x] Diseñar la API del Worker con identidad verificada por el servidor. Usar una identidad simulada únicamente en pruebas. El cliente nunca decide por sí solo su usuario, rol o plan.
- [x] Traducir las reglas de acceso por operación. Cubrir dueño, administrador, miembro, lector, invitado limitado a una obligación, usuario externo y anónimo. Verificar tanto lectura como escritura, agregados, archivos y revocación.
- [x] Aplicar consultas parametrizadas, validación de entradas y límites de página y lote. Excluir respuestas privadas de la caché compartida. Asegurar que errores, métricas y trazas no expongan información financiera.
- [x] Definir el alcance del cifrado en el dispositivo y de extremo a extremo. D1 usa [claves gestionadas por Cloudflare](https://developers.cloudflare.com/d1/reference/data-security/). Si se requiere ocultar contenido al proveedor, probar cifrado en el cliente, recuperación, rotación, nuevo dispositivo y acceso compartido. Documentar efectos en búsquedas, alertas, informes e IA.

### A3. Datos y descargas completas

29-12-2026 · [Campos, restricciones, cursores y resultados contra PostgreSQL](cloudflare/datos.md).

- [x] Modelar claves, relaciones, restricciones, valores predeterminados, índices y borrados. Mantener las migraciones de D1 separadas de las de Supabase. Documentar el esquema y la correspondencia de campos.
- [x] Conservar la precisión de importes, tipos de cambio y campos de cuatro decimales. Verificar negativos, nulos, redondeo, límites de identificadores, UTC, microsegundos, zonas horarias y cierres de mes.
- [x] Implementar un adaptador de pruebas del [contrato de sincronización](../lib/offline/sync-types.ts). Mantener el piloto desconectado del entorno real y reutilizar el motor existente.
- [x] Completar `pull_changes` para todas las tablas de [la copia local](../lib/offline/schema.ts), incluidos cambios simultáneos, cursores por tabla, empates de fecha, solape, páginas vacías y reanudación tras un corte.
- [x] Implementar `pull_subscription_occurrences` con autorización por suscripción y `sync_live_ids` para reconciliar eliminaciones. Evitar borrar o sobrescribir cambios locales pendientes.
- [x] Probar descargas iniciales, incrementales y sin novedades. Verificar que una página fallida no avance el cursor ni produzca un total parcial presentado como definitivo.

### A4. Escrituras y pruebas financieras

29-12-2026 · [Escrituras y reinicios](../experiments/cloudflare/write.test.mjs) y [66 escenarios offline](../experiments/cloudflare/offline.test.mjs) en el entorno de A1.

- [x] Implementar `reserve_ids` por tabla y comprobar concurrencia entre dispositivos, agotamiento de reservas, reinicio, IDs existentes y referencias entre filas creadas sin conexión.
- [x] Implementar `push_batch` para altas, cambios, anulaciones y bajas. Mantener `op_id`, versión base y resultados `applied`, `merged`, `review`, `noop` y `rejected`.
- [x] Reproducir el reintento tras perder la respuesta de una escritura confirmada. La deduplicación y el cambio financiero deben quedar guardados juntos. Repetir desde dos dispositivos.
- [x] Hacer atómicos los grupos de operaciones. Simular fallos en la primera, intermedia y última escritura, grupo incompleto y reenvío. Verificar que un grupo fallido deje intactos saldo, eventos y registro de deduplicación, y que los grupos independientes mantengan su resultado. Evaluar los [lotes transaccionales de D1](https://developers.cloudflare.com/d1/worker-api/d1-database/) y probar también rechazos de negocio que no lanzan error SQL.
- [x] Comparar cuentas, ingresos, gastos, transferencias entre monedas, ajustes, reembolsos, divisiones, tarjetas, créditos, deudas, abonos parciales, sobrepagos, presupuestos, suscripciones e ingresos recurrentes.
- [x] Contrastar con PostgreSQL y los cálculos de DarkMoneyShared por cuenta, moneda, periodo y espacio. Verificar historial, saldo inicial y final, neto, cuotas, importes pendientes, alertas y reportes. Toda diferencia debe tener explicación y prueba. [Conciliación SQL, móvil y Shared](../experiments/cloudflare/finance.test.mjs).
- [x] Simular reinicios, dos ediciones simultáneas, borrado frente a edición, pérdida de red, sesión expirada y revocación mientras quedan escrituras en cola. Proteger la información del usuario anterior al cambiar de cuenta.

### A5. Cierre del primer objetivo

29-12-2026 · [Informe de pruebas, diferencias, costes y decisión para B](cloudflare/informe.md). Verificación completa con web correcta en 7280a4a1.

- [x] Ejecutar los escenarios aplicables de la suite offline con ambos adaptadores. Incluir las pruebas nuevas en un comando repetible. Registrar qué cubren las pruebas y las diferencias de contrato pendientes.
- [x] Medir lecturas y escrituras por operación, consultas simultáneas, volumen transferido y coste de sincronizar sin novedades. Identificar consultas que recorren todo el historial.
- [x] Estimar el coste mensual para uso actual, doble y diez veces mayor. Sumar [Workers](https://developers.cloudflare.com/workers/platform/pricing/), [D1](https://developers.cloudflare.com/d1/platform/pricing/), archivos, operaciones, tareas, registros, respaldos y cualquier servicio que permanezca en Supabase. Separar correo, IA, pagos e impuestos. Tratar US$5 como objetivo y precio mínimo de Workers Paid, con posibles cargos por consumo.
- [x] Entregar una tabla con diferencias, pruebas, estimaciones, fallos reproducibles y decisión entre seguir con Supabase optimizado, probar una solución híbrida o ampliar el piloto de Cloudflare. Una comparación local por sí sola deja abierta la decisión de producción.

## B · Integración y validación antes de migrar

**31-12-2026 · [Informe local y decisión](cloudflare/fase-b.md).** B3 completado en el laboratorio. B1 y B2 pendientes de servicios externos y equipos reales. El control de gestos es condicional y no aplica. PostgreSQL continúa como único escritor. Se aplaza C por rendimiento y validaciones pendientes. La [guía de reproducción](../experiments/cloudflare/README.md) identifica las dependencias y la rama web local.

### B1. Identidad, clientes y servicios

30-12-2026 · [Auth, clientes y R2](cloudflare/fase-b.md) y [pruebas de cobros y tareas](cloudflare/fase-b.md#cobros-avisos-y-automatizaciones). Pendientes Google real, Android en segundo plano, push, servicios externos y facturación con los proveedores. Solo pruebas locales, sin despliegue.

- [x] Preparar un entorno de pruebas aislado con datos sintéticos, secretos independientes y métricas sin datos personales. Definir límites de consumo y alertas. Confirmar el coste antes de activar recursos de pago.
- [ ] Evaluar mantener Supabase Auth inicialmente. Probar registro, correo y contraseña, Google, recuperación, renovación, expiración, cierre de sesión, revocación y eliminación de cuenta. Preservar IDs y planificar qué ocurre con las sesiones ya instaladas.
- [x] Integrar móvil y web mediante un selector de backend por entorno y espacio. Definir cómo convivirán versiones antiguas y nuevas. Mantener un único destino de escritura por espacio.
- [x] Migrar o conservar explícitamente las consultas de cada módulo, incluyendo filtros, paginación, búsquedas, informes, exportaciones, colaboradores, invitaciones, permisos Pro y enlaces profundos.
- [x] Validar adjuntos y avatares. Comparar permisos, contenido, tamaño, metadatos, caducidad de enlaces, borrado y recuperación. Separar archivos privados de recursos públicos.
- [ ] Comprobar notificaciones Android en segundo plano, detección por correo, conciliación y deshacer. Cubrir deduplicación, notificaciones push, tareas programadas, tipos de cambio y funciones de IA.
- [ ] Ensayar pagos, planes y facturación de Paddle y Mercado Pago en pruebas. Validar origen, reenvíos y eventos fuera de orden. Prevenir cobros, avisos y tareas duplicados durante el cambio.

### B2. Rendimiento y comprobación en dispositivos

30-12-2026 · [Diagnóstico parcial](cloudflare/fase-b.md) y [100 muestras por flujo, límites y preparación del candidato](cloudflare/medicion-b.md). El resultado local no cumple el umbral acordado. Faltan las pruebas físicas. El control de gestos no aplica a estos cambios.

30-12-2026 · [Alerta de memoria, optimización de Supabase y mediciones del historial](cloudflare/memoria-supabase.md). Se verificaron los cambios con datos sintéticos. Los cambios están sin desplegar.

31-12-2026 · [Carga del panel y adjuntos](cloudflare/memoria-supabase.md#revisión-del-31-de-diciembre) y [comparación con reservas agrupadas](cloudflare/medicion-b.md). Se contrastaron las muestras del panel con cancelaciones y actividad del servidor. No se obtuvieron entradas y salidas de swap por minuto ni esperas de bloqueo históricas. El diagnóstico privado permanece fuera de Git. En la prueba HTTP local de 100 vueltas se redujeron las solicitudes por motor de 2.400 a 1.100. D1 siguió por encima del p95 de PostgreSQL al confirmar en las dos ejecuciones. El [desglose por etapa](cloudflare/medicion-b.md#31-de-diciembre--tiempo-de-confirmación-por-etapa) identifica el envío de movimientos como la mayor diferencia media. No pasar a C.

31-12-2026 · [Optimización de movimientos e historial](cloudflare/medicion-b.md#31-de-diciembre--escritura-de-movimientos-e-historial-de-suscripciones). Las llamadas del Worker a D1 bajaron de 2.400 a 1.800 en 100 ciclos. Se conciliaron 200 movimientos y se compararon historiales paginados de 600 y [10.000 pagos](cloudflare/medicion-b.md#prueba-de-escala-con-10000-pagos) con PostgreSQL. La confirmación completa sigue por encima del umbral. Se mantiene pendiente la validación en teléfonos y redes equivalentes.

- [x] Contrastar el cliente sin conexión con PostgreSQL en local para 10.000, 50.000 y 100.000 movimientos. [Pruebas del 31-12-2026 y comparación con el servidor limitado a 500 MiB](cloudflare/escala-supabase.md). Se verificaron ambas rutas, la consulta actual y la versión opcional de conciliación, con datos ficticios. La nueva función sigue desactivada. Quedan pendientes las comparaciones en dispositivos y la medición de memoria del servicio alojado.
- [x] Separar guardado local, envío, lectura y confirmación con dos rutas de PostgreSQL. [800 confirmaciones por serie y control con PostgreSQL 16](cloudflare/confirmacion-supabase.md). El 31-12-2026 se pasó de tres a dos solicitudes en el piloto sin divergencias en los casos ensayados. Con 100.000 movimientos la mejora del p95 fue del 43,2 % con 100 pagos y del 14,5 % con 10.000. La opción queda apagada y la aceptación en dispositivos sigue abierta.
- [x] Medir y corregir la descarga repetida de 10.000 identificadores de pagos. [Ensayo del 31-12-2026 con 100.000 movimientos](cloudflare/historial-suscripciones.md). El p95 de confirmación pasó de 16,345 a 6,041 ms frente al piloto anterior y de 18,142 a 5,902 ms frente a las consultas separadas. Se comprobaron traslados, caducidad, revocación, reversión y recuperación de una edición de siete céntimos. Las opciones siguen apagadas y la validación en dispositivos permanece abierta.
- [x] [Comprobar guardado y reapertura de SQLite](cloudflare/guardado-local.md) con hasta 100.000 movimientos y conciliar 1.200 altas editadas con PostgreSQL. El 01-01-2027 se repitieron 500 altas y 500 ediciones por tamaño. Con 20.000 registros de historial se verificaron otras 600 ediciones, anulaciones y eliminaciones, además del aislamiento de espacios.
- [x] [Validar la cola en Chrome y Edge](cloudflare/guardado-local.md#cola-web-real-en-dos-navegadores) con 100 altas por navegador, cierre y reapertura, dos pestañas y pérdida de confirmación. Se conserva pendiente la prueba de la interfaz completa y redes reales.
- [x] [Simular siete conexiones concurrentes con 500 MiB](cloudflare/guardado-local.md#siete-conexiones-y-500-mib). En PostgreSQL local, 700 lecturas por ruta y p95 de 34,558 a 12,624 ms. El pico de 222,59 MiB incluye ambas rutas y no mide la RAM de Supabase.
- [x] [Repetir la comparación HTTP con las mismas reservas agrupadas](cloudflare/guardado-local.md#comparación-de-la-fase-b) tras los cambios de guardado. PostgreSQL confirmó en 31,305 ms y D1 en 37,076 ms en el p95 de la serie aislada. D1 no cumple el criterio del 30 %. Mantener el único escritor actual.
- [x] [Optimizar las altas del Worker y probar la recuperación de la cola](cloudflare/confirmacion-worker.md) el 01-01-2027. De tres peticiones HTTP a una por confirmación individual en caliente. En la última serie pequeña, p95 de 26,079 ms en D1 y 14,107 ms en PostgreSQL. No se alcanza el 30 %.
- [x] [Conciliar las confirmaciones con 100.000 movimientos y 10.000 pagos](cloudflare/confirmacion-worker.md#historial-grande). Tras 100 altas por motor, una edición y una baja de pagos, coincidieron 100.100 movimientos y 9.999 pagos en ambos servidores y ambas copias locales. El p95 de 39,764 frente a 255,655 ms se midió con todos los identificadores de pagos. El guardado local de D1 fue 0,040 ms más lento en el p95 de esta serie.
- [x] [Repetir el escenario grande con marcas de versión del historial en ambos motores](cloudflare/versiones-worker.md). El 01-01-2027 se omitieron los IDs de pagos en 99 de 100 confirmaciones por motor. D1 leyó un 97,6 % menos de filas. La ventaja de D1 en el p95 frente a PostgreSQL fue del 25,8 % y del 20,3 % en dos series. No se alcanzó el 30 %. Mantener PostgreSQL como único escritor.
- [x] [Comprobar pagos estables, ediciones, bajas, caducidad y revocación](cloudflare/versiones-worker.md#ediciones-bajas-y-permisos). Se verificaron 100 sincronizaciones por escenario y motor, los importes al céntimo y el bloqueo de las 200 lecturas sin permiso. En una edición de D1 se midieron 4 filas escritas con un miembro y 10 con siete.
- [x] [Descargar únicamente pagos editados y bajas recientes](cloudflare/cambios-pagos.md). El 01-01-2027, con 10.000 pagos y 100 repeticiones por flujo y motor, los bytes recibidos al editar y borrar cayeron más del 96 %. En PostgreSQL el p95 de edición pasó de 211,407 a 6,037 ms y en D1 de 33,404 a 9,708 ms. Se conserva el cotejo de IDs al caducar la marca o superar las 16 modificaciones.
- [x] [Probar la recuperación de SQLite y conciliar 100.100 movimientos](cloudflare/cambios-pagos.md#confirmación-de-movimientos). Pasaron reapertura sin red, interrupción de una transacción, respuestas incompletas, invalidación de la marca y aislamiento. El p95 de confirmación con cambios parciales fue de 12,979 ms en PostgreSQL y 13,039 ms en D1. Mantener PostgreSQL como único escritor y las opciones de laboratorio desactivadas.
- [x] [Compactar la conciliación de los cinco minutos](cloudflare/conciliacion-periodica.md). El 01-01-2027 se cotejaron 500 ciclos locales con 100.000 movimientos y 10.000 pagos de partida. El p95 optimizado fue 190,529 ms en PGlite y 61,162 ms en D1. La descarga bajó más del 99,6 % en ambos. Se conservaron los permisos, las bajas y un gasto concurrente sin conexión. La confirmación de gastos sigue sin alcanzar el objetivo del 30 %. Mantener la opción desactivada fuera del laboratorio.
- [x] [Agrupar las lecturas de confirmación y evitar repetir el movimiento en la respuesta](cloudflare/confirmacion-agrupada.md). El 01-01-2027 se probaron dos series de 100 gastos por escenario y cliente, con un total de 1.800 confirmaciones locales. En D1 se pasó de 21 a 11 sentencias por operación, con un 50,48 % menos de lecturas y un 43,16 % menos de descarga en la mezcla ensayada. No hubo pérdidas ni duplicados. El p95 no alcanzó la mejora del 30 % frente a PGlite. Las opciones siguen desactivadas por defecto.
- [x] [Separar el tiempo de confirmación y medir la reconexión de la cola de movimientos](cloudflare/latencia-y-reconexion.md). El 01-01-2027 se ensayaron 1.200 confirmaciones individuales y 600 reconexiones locales con diez altas cada una. Agrupar escrituras redujo el p95 de reconexión un 39,98 % y un 44,31 % frente a D1 anterior, con dos lecturas más por alta. Coincidieron los saldos, movimientos y pagos con PostgreSQL. La confirmación individual sigue por encima de PGlite y falta validar el guardado en dispositivos. Activación solo en pruebas.
- [x] [Reunir cambios e historial al confirmar con una versión previa](cloudflare/lectura-conjunta.md). El 01-01-2027 se contrastaron 1.800 confirmaciones con cambios simultáneos y 900 en SQLite, Chrome y Edge. D1 pasó de 11 a 5 sentencias y redujo un 48,55 % las lecturas en la mezcla medida, con las mismas escrituras y bytes. Coincidieron saldos y registros. El p95 no alcanzó el objetivo frente a PGlite. La opción sigue desactivada.
- [x] Correlacionar el panel de memoria y swap de Supabase con CPU, disco, conexiones, bloqueos y cancelaciones. Distinguir memoria de caché, tamaño de base y memoria disponible. Si falta acceso a una métrica, anotarlo.
- [ ] Comparar la misma versión optimizada contra ambos servicios con los mismos datos, dispositivo, red, región y carga. Separar arranque en frío y en caliente, panel principal, movimientos, guardado local, confirmación remota y regreso del segundo plano.
- [x] Registrar tamaño de muestra, mediana, percentil 95, errores, reintentos y consumo. Criterio acordado antes de medir el 30-12-2026, 100 repeticiones por flujo crítico en condiciones comparables y reducir al menos un 30 % el tiempo del percentil 95 de los flujos lentos sin empeorar el guardado ni la tasa de errores.
- [ ] Probar en iPhone, Android y web con Wi-Fi, red móvil, modo avión, cambio de red, cierre forzado, reapertura y dos dispositivos. Seguir la [guía de prueba física](OFFLINE_DEVICE_TEST.md) y comprobar el [cifrado local](OFFLINE_ENCRYPTION.md) en los binarios usados.
- [ ] Si se tocan pestañas, listas o gestos, verificar en iOS las filas 1, 2 y 4 al alternar Movimientos → Cuentas → Movimientos, con y sin desplazamiento, conservando filtros y posición.
- [x] Separar resultados de compilación, publicación e instalación efectiva. Registrar versión y dispositivo. Preparar la distribución de la optimización móvil pendiente y su reversión.

### B3. Ensayo de migración y recuperación

30-12-2026 · [Ensayo sintético, resultados, ventana y límites de recuperación](cloudflare/retorno-b.md) y [coste, diferencias y decisión](cloudflare/fase-b.md#resultado-y-decisión).

- [x] Ensayar exportación, transformación, carga y repetición con datos ficticios. Verificar recuentos por espacio y tabla, relaciones, identificadores, fechas, archivos, permisos y saldos exactos. Medir duración y espacio necesario.
- [x] Preparar copias cifradas de datos, objetos y configuración. Probar restauración en un destino aislado y documentar tiempo de recuperación y pérdida máxima tolerable. Revisar [restauración de D1](https://developers.cloudflare.com/d1/reference/time-travel/).
- [x] Ensayar el cambio con escrituras concurrentes y teléfonos desconectados. Definir punto de corte, tratamiento de reservas de ID, confirmaciones, últimos cambios y operaciones que llegan tarde.
- [x] Ensayar el regreso a Supabase **después** de escribir en D1. Reaplicar una sola vez las operaciones nuevas, reconciliar archivos y verificar todos los saldos antes de reabrir escrituras.
- [x] Presentar coste y rendimiento medidos, diferencias funcionales, riesgos, ventana de cambio y responsables de reversión. Aplazar el cambio ante accesos indebidos, diferencias financieras, pérdidas, duplicados, restauración fallida o costes fuera del presupuesto acordado.

## C · Cambio de producción con autorización expresa

- [ ] Confirmar alcance, cuenta, límite de gasto, tratamiento de datos reales y ventana de cambio. Registrar versiones, destino de escritura y copia recuperable antes del primer traslado.
- [ ] Validar con un espacio piloto autorizado. Comparar lecturas sin provocar cobros, notificaciones ni escrituras dobles. Comprobar clientes antiguos y colas sin enviar.
- [ ] Migrar por grupos de espacios. En cada grupo conciliar los últimos cambios, validar acceso y saldos y observar latencia, errores, colas y gasto. Ante una desviación crítica, detener la ampliación y ejecutar la reversión ensayada.
- [ ] Comprobar tras el cambio los procesos diarios y recurrentes, cierres de mes, cobros, restauración, bajas y revocaciones. Comparar la factura con la estimación.
- [ ] Mantener Supabase recuperable durante el periodo acordado. Retirar exclusivamente los servicios aprobados al finalizar la coexistencia. Verificar que DarkFit y los demás proyectos queden intactos.
- [ ] Entregar diagrama final, inventario actualizado, pruebas, informe de conciliación, coste, alertas, instrucciones de recuperación y riesgos aceptados. Documentar las dependencias que permanezcan activas.

## Comandos de referencia

Desde la raíz de DarkMoneyApp, con las dependencias móviles instaladas. En PowerShell se puede usar `npm.cmd` si la política local bloquea `npm.ps1`.

```sh
npm ci --prefix experiments/cloudflare
npm test --prefix experiments/cloudflare
# B requiere Docker y la copia de pruebas web indicada en experiments/cloudflare/README.md
npm run test:b --prefix experiments/cloudflare
node --test supabase/tests/budget-progress.test.mjs
npm run test:offline-e2e
npm run test:catalog-money
npm run test:accounts
npm run test:movements
npm run test:dashboard
npm run test:parity
npm test -- --ci
node vendor/verify.mjs
npm run typecheck
npm run lint
git diff --check
```

Al tocar los clientes, añadir la exportación para iOS y Android, la compilación web y sus suites de paridad, pagos, suscripciones y cola offline. Seguir las instrucciones de cada repositorio y separar los commits por unidad lógica. Documentar cada migración nueva de Supabase en el diccionario local. El último lint global registró 34 errores de la regla ausente `import/first` y 420 advertencias. Comparar con la línea de base de cada ejecución.
