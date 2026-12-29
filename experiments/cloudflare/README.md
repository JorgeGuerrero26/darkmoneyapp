# Piloto local de sincronización con D1

Se prueba la descarga incremental de movimientos de un espacio. El Worker se ejecuta con Miniflare en la interfaz de red local. Tanto D1 como PostgreSQL (PGlite) usan datos ficticios y se descartan al terminar. La app sigue usando Supabase.

## Ejecución

Usar Node 24 o superior con las dependencias del proyecto móvil instaladas. Desde la raíz del repositorio, ejecutar

```sh
npm ci --prefix experiments/cloudflare
npm test --prefix experiments/cloudflare
```

## Alcance

- Se compara la respuesta del Worker con la función `pull_changes` de las migraciones reales que carga el servidor local de pruebas del motor sin conexión.
- Hay 2.001 movimientos del espacio autorizado con la misma fecha de actualización y otro en un segundo espacio. Se comparan `id`, `workspace_id`, `updated_at`, `source_amount`, el orden, la paginación y el desempate por ID.
- Se comprueba el margen de dos minutos al finalizar la descarga, una actualización tardía, la ausencia de cambios y la revocación de acceso entre peticiones.
- El piloto admite una tabla, importes positivos en centavos, fechas UTC en milisegundos y páginas de hasta 1.000 filas. El contrato completo incluye más campos, tablas y precisión temporal.

## Antes de conectar una app

La identidad de prueba vive exclusivamente en el simulador. Mantener este piloto fuera de producción. Una integración real necesita verificar la sesión, cubrir el resto del contrato y probar escrituras, conflictos, operaciones atómicas y recuperación. Las mediciones de tiempo del proceso local incluyen el arranque de los simuladores y carecen del recorrido de red de un teléfono.

Para decidir sobre una migración, comparar el mismo conjunto sintético y las mismas operaciones en ambas plataformas desde el mismo dispositivo. Registrar mediana y percentil 95 de latencia, errores, filas leídas y escritas, transferencia y coste mensual proyectado. Verificar también los saldos por moneda y el aislamiento entre espacios antes de mover datos reales.
