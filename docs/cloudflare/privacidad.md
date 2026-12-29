# A2 · Diseño propuesto y límites de confianza

29-12-2026 · Entorno de [A1](inventario.md). [Pruebas locales](../../experiments/cloudflare/access.test.mjs) con Worker, siete perfiles y WebCrypto. Ningún secreto o sujeto real. Esta política es objetivo del piloto, pendiente de cotejar con el cuerpo de cada política SQL y los clientes antes de sustituir RLS.

## Acceso

POST JSON sin caché. El intermediario de pruebas entrega únicamente un UUID por sesión efímera opaca. Falta en B un verificador de Supabase Auth que compruebe firma, emisor, audiencia, caducidad, sesión revocada y rotación antes de resolver el usuario. Comprobar membresía en cada petición y dentro de la transacción de escritura. Resolver el plan en el servidor de facturación. Ningún endpoint de pago en A. Ignorar identidad, plan y rol del cuerpo. Límites de 512 KiB, 1.000 filas por página, 100 operaciones por envío, 2–10 por grupo, 500 reservas y listas cerradas de tablas. Valores enlazados, errores con códigos fijos, cero trazas de cuerpos, cabeceras o SQL con valores. Prohibir acceso directo a D1 desde los clientes.

|Perfil|Espejo, agregados y adjunto privado|Escribir libro y adjunto|Administración futura|
|---|---|---|---|
|Dueño|Su espacio|Sí|Transferencia, miembros y baja|
|Administrador|Su espacio|Sí|Miembros sin elevarse a dueño|
|Miembro|Su espacio|Sí|Ninguna|
|Lector|Su espacio|Denegado|Ninguna|
|Invitado|Solo id y estado de la obligación compartida|Denegado|Ninguna|
|Externo o revocado|Denegado|Denegado|Ninguna|
|Anónimo o sesión caducada|401|401|Ninguna|

El adjunto se prueba con un objeto ficticio acotado en D1. En B mantener Storage privado, verificar rutas, tamaño y tipo de archivo, impedir URLs públicas y acotar enlaces firmados. Un enlace aún válido o una copia descargada puede sobrevivir a la revocación. Borrar comparticiones al retirar un miembro salvo permiso independiente explícito.

## Exposición y ciclo de vida propuesto

|Flujo|Visibilidad y procesamiento|Retención y borrado objetivo|
|---|---|---|
|Sesión, cola, borradores, notificaciones capturadas|Solo dispositivo, almacén de claves del sistema y base cifrada por usuario, bloqueo al salir. Excluir de copias del SO. En web evitar persistir secretos en almacenamiento legible por scripts.|Descartar captura tras procesar, cuarentena cifrada de pendientes hasta confirmar o descarte autorizado. Cerrar conexiones, purgar memoria y caché al cambiar de identidad.|
|Libro, IDs, estados, fechas y tipos|Cliente y servidor para conflictos, consistencia, informes y alertas. El proveedor podría ver campos en claro.|Hasta baja o borrado autorizado, reconciliar todos los dispositivos. Conservar deduplicación al menos hasta agotar reintentos, impedir reenvío fuera del horizonte antes de purgar.|
|Notas, documentos y adjuntos|Cifrado de extremo a extremo propuesto. Mantener índices de texto descifrado solo localmente.|Borrar objeto y sobres de claves al eliminar. Rotar tras revocar y recifrar material vigente.|
|Correo entrante y saliente|Proveedor ve remitente, destino y contenido enviado. Alias rotatorio, minimizar campos y avisos, sin saldos en push.|Descartar original al extraer, caducar alias al revocar. Exigir plazo contractual antes de habilitar.|
|IA y embeddings|Desactivados en el piloto. Solo fragmentos autorizados y minimizados por finalidad, sin credenciales, contactos o notas por defecto.|Sin persistencia de prompts como objetivo. Borrar vectores y respuestas al revocar, verificar retención de terceros antes de habilitar.|
|Diagnóstico, respaldo|Contadores y tiempos agregados. Respaldo independiente cifrado y con acceso auditado.|Propuesta de 7 días para diagnóstico, 30 para copias. Aplicar registro de bajas tras restaurar, probar purga.|

[D1 cifra en reposo con claves del proveedor](https://developers.cloudflare.com/d1/reference/data-security/). El ensayo local cifra una nota con AES-GCM y contexto de espacio, fila y versión. Cada dispositivo y la recuperación offline tienen un sobre RSA-OAEP. Se verifican nuevo dispositivo, compartición, rotación y rechazo de clave antigua y contexto ajeno. Una clave antigua aún descifra copias antiguas. Perder todos los dispositivos y la recuperación implica pérdida. Pendientes la custodia segura, autenticidad de claves públicas, restauración real, cifrado de SQLite y rotación masiva. Los campos ocultos al servidor quedan fuera de búsquedas, IA, alertas y totales remotos salvo procesamiento local o autorización específica.

## Distribución

[D1 ejecuta las consultas de cada base en serie](https://developers.cloudflare.com/d1/platform/limits/). Con 5 ms por consulta se estiman hasta 200 consultas/s por base antes de colas, sin contar red. El máximo de pago es 10 GB por base, con recuperación temporal de 30 días. Con 2 KiB efectivos por fila cabrían unos 4,8 millones de filas antes de reservar margen e índices. Medir tamaño real de índices y recibos.

|Diseño|Alta, expulsión y acceso compartido|Capacidad y restauración|
|---|---|---|
|Compartida, elegida para A|Una membresía por espacio y usuario. Verificación central, alta y revocación simples. Mayor impacto de un filtro omitido.|Cola y límite comunes. Restaurar en base auxiliar y reconciliar solo el espacio afectado.|
|Una por espacio|Directorio autorizado, nunca ruta elegida por cliente. Duplicar permisos con versión y denegar ante desfase. Compartir una obligación exige proyectar desde la base origen.|Paralelismo entre espacios y restauración acotada, más migraciones, coordinación y consultas cruzadas sin transacción global.|

Mantener por ahora Auth, Storage, funciones, cron y autoridad financiera en Supabase. Evaluar partición solo con tiempos de espera o tamaño medidos y recuperación ensayada.
