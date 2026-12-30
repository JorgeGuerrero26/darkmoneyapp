# B3 · Ensayo local de recuperación y retorno

30-12-2026. Se usaron PostgreSQL en PGlite con las migraciones del motor y catálogos de prueba ampliados, D1 y dos depósitos R2 efímeros. Se excluyeron producción, credenciales existentes y registros reales. El ensayo demuestra el procedimiento en un conjunto pequeño. Los scripts no son herramientas de migración de producción.

## Copia y restauración

[Prueba de traslado](../../experiments/cloudflare/phase-b/transfer.test.mjs) y [transformaciones](../../experiments/cloudflare/phase-b/transfer.mjs). Se exportaron en transacción dos espacios con una fila por tabla en cada una de las 15 tablas, tres membresías y tres objetos. Se conciliaron todos los campos de las 30 filas incluyendo identificadores, relaciones, microsegundos, importes como decimales, permisos, reservas, configuración, bytes y metadatos de los objetos. Saldos iniciales tras el traslado de 97,50 PEN y −22,50 USD. La segunda importación no modificó nada. La prueba de referencia cruzada entre espacios revirtió todas las filas. Se recuperó el destino parcialmente preparado con los mismos objetos y se comprobó por separado la restauración a otro destino vacío.

Se midieron 12.710 bytes JSON y 12.738 cifrados incluyendo etiqueta e IV. Se usó AES-256-GCM con contexto autenticado, llave aleatoria separada en memoria y un IV por copia. Una llave ajena y la alteración de un byte impidieron restaurar. En una ejecución, exportación más cifrado 20 ms, carga verificada 629 ms, restauración y segunda comprobación 709 ms. No incluyen aprovisionamiento, tamaño físico de índices ni latencia remota. Objetivo de pérdida cero para las escrituras confirmadas y anotadas durante el corte. Una copia por sí sola pierde todo lo posterior a su instante. Con una copia diaria aislada la ventana potencial sería de hasta 24 horas.

[Time Travel de D1](https://developers.cloudflare.com/d1/reference/time-travel/) ofrece marcadores y recuperación temporal de la base durante 7 días en Free y 30 en Paid. No se invocó en una cuenta. Antes de un ensayo remoto guardar marcador, versión de código, esquema y manifiesto de objetos aparte. Aislar escrituras y programación, recuperar D1 en entorno controlado y conciliar también R2, Auth y bajas. Ninguna copia restaurada debe entrar en servicio automáticamente.

## Punto de corte y regreso

[Coordinador experimental](../../experiments/cloudflare/phase-b/cutover.mjs) y [prueba](../../experiments/cloudflare/phase-b/cutover.test.mjs).

1. Bloquear nuevas peticiones de escritura y reservas, esperar las llamadas en vuelo y conservar los op_id confirmados. El servidor PG aceptó la operación iniciada antes del cierre. La siguiente quedó bloqueada. La copia contiene el último valor reservado de cada secuencia, incluidos los identificadores aún sin utilizar en el teléfono.
2. Cargar el destino cerrado y verificar de nuevo el origen. Habilitar solo D1 para el ensayo. Consultar los recibos de la etapa PG ante una confirmación perdida. Comprobar que la cola offline conserva su ID previo y termina vacía. La primera reserva nueva debe superar el máximo reservado en origen.
3. Registrar los intentos cifrados. Volver a cerrar, esperar la última escritura y emparejar op_id y contenido con los recibos de D1. Solo reaplicar los confirmados mediante push_batch de PG. Un recibo sin intento conocido impide abrir. Reconciliar límites de secuencias y archivos creados, conservados o eliminados.
4. Abrir PG solo tras comprobar cada saldo y todos los campos de negocio, incluido occurred_at. PG asigna sus propios created_at y updated_at a las nuevas filas reejecutadas. Para un corte real hay que invalidar cursores y reconciliar versiones base sin aplastar cambios pendientes. El segundo retorno y el reenvío del pago conservaron los recuentos.

Cinco operaciones confirmadas en cuatro lotes, con carrera de dos dispositivos sobre la misma operación, alta desde SQLite sin conexión, pago con evento vinculado, un recibo nuevo y otro borrado. Siete movimientos finales. Saldo de 91,25 PEN y −22,50 USD. La desviación deliberada del saldo bloqueó la reapertura. Ventanas medidas de 685 ms de corte y 227 ms de vuelta con los destinos ya arrancados. Se requiere una medición a escala antes de comprometer una ventana real.

## Condiciones para repetir

La exclusión de escritores y el diario cifrado viven en un único proceso de prueba. El origen del diario, las copias y las llaves desaparecen al terminar. Una caída del proceso exigiría almacenamiento duradero y custodia externa de la llave. El piloto no restaura los 50 recursos públicos, reglas RLS completas ni proveedores. No se aprobará producción hasta coordinar versiones antiguas, cerrar el acceso de escritura directo, verificar todos los escritores, conservar el diario fuera del proceso y realizar una restauración en infraestructura de pruebas.

El responsable de backend debe cerrar y reabrir el escritor y verificar recibos y versiones. El responsable de datos debe conciliar y validar restauración y saldos. El responsable de clientes debe comprobar colas instaladas, miembros, caducidad y retorno tras reconectar. El titular del servicio autoriza coste y ventana. Son responsabilidades propuestas sin asignar a personas. Cualquier acceso indebido, diferencia de dinero, pérdida, duplicado, fallo de recuperación o coste no aprobado mantiene el cambio suspendido.
