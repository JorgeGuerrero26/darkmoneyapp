# Retraso de envío de dos movimientos

El usuario reportó aproximadamente 15 minutos con cambios pendientes y después confirmó el envío de ambos. Investigación del 2026-12-01 (hora de Perú/Bogotá; eventos del 2026-12-02 en UTC).

## Evidencia y límites

- Se encontraron dos movimientos recientes del espacio usado por el teléfono, creados en servidor a las 03:03:52 y 03:04:13 UTC. No se modificaron datos de producción.
- Los logs del iPhone muestran errores de red/abort y un timeout de comprobación de sesión. El gateway registró respuestas 200 de push_batch con tiempos de origen de aproximadamente 43,7 s, 9,9 s y 1,5 s. Son indicios de degradación real, no prueba de una espera continua de 15 minutos en una sola llamada.
- El último arranque registrado usaba la OTA iOS 01a2132e-742e-76c9-ac5c-6ae105b437a1, publicada el 25 de noviembre para runtime 1.3.0. No demuestra que el incidente ocurriera con la modularización más reciente. Falta confirmar la actualización instalada en el teléfono.
- No hay telemetría de cada fase del ciclo offline para reconstruir los 15 minutos completos. Las causas de la degradación temporal de red/servidor no se han aislado.

## Corrección preventiva

- El transporte offline aplica el deadline existente a toda la RPC, incluida la espera previa de sesión. El timeout de fetch por sí solo empieza después de obtener el token. Se transmite AbortSignal y se cancela también una petición que se desbloquee tarde.
- El motor envía operaciones antes de reponer IDs. La reposición se hace al final, cede si aparecen pendientes en ese espacio y deja de multiplicar peticiones ante un fallo de transporte.
- Un timeout no elimina operaciones ni cambia sus op_id: se conservan para reintentar con la deduplicación del servidor. No se modificaron esquema, políticas de sesión ni datos financieros.

## Verificación

Las pruebas nuevas simulan espera de sesión sin fetch, límites de lectura/escritura, error del backend, reserva lenta, llegada de escrituras durante la reposición y reintento con los mismos IDs. Pasaron 38 pruebas dirigidas, la suite general (258 suites / 1.990 pruebas), las 66 pruebas offline con SQLite/PostgreSQL local, TypeScript, lint de los archivos modificados y las 5 pruebas del publicador OTA. La prueba física y la entrega efectiva durante una caída de conexión siguen siendo comprobaciones separadas.

## Publicación

Corrección `d0c4a172` publicada desde main al canal/rama preview para iOS y Android:

- [Runtime 1.3.0](https://expo.dev/accounts/adriangmori/projects/darkmoney/updates/78e7fcbb-359f-4c76-9e73-2355d6fb05ef).
- [Runtime 1.2.0](https://expo.dev/accounts/adriangmori/projects/darkmoney/updates/9f948535-2f47-4126-af49-8bd1560902b8).

Expo confirmó ambos grupos. El publicador verificó rutas, fuentes y recursos de cada plataforma y restauró app.json a 1.3.0. Sigue pendiente confirmar la instalación y el comportamiento en el teléfono.
