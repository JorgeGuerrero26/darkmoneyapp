# Laboratorio local de sincronización de DarkMoney

Solo datos sintéticos. Node 26.12.1 y npm 11.20.0 en Windows, con dependencias del proyecto móvil instaladas. Desde DarkMoneyApp ejecutar

```sh
npm ci --prefix experiments/cloudflare
npm run verify --prefix experiments/cloudflare -- --web
```

La opción --web requiere el repositorio hermano DarkMoney con sus dependencias instaladas. Se puede omitir para ejecutar en un checkout de móvil aislado. En PowerShell usar npm.cmd si los scripts están bloqueados. El laboratorio contiene sus propias dependencias de desarrollo. NODE_PATH solo aporta fake-indexeddb al proceso de pruebas web. El script parte de la raíz para que PGlite encuentre las migraciones de Supabase.

El verificador ejecuta aislamiento de presupuesto, los 66 escenarios del motor con PostgreSQL, pruebas de catálogo y movimientos, 14 programas de cuentas, dashboard y paridad en resolución bundler, todas las pruebas de este laboratorio y, con --web, doce suites web. Para repetir solo el laboratorio usar `npm test --prefix experiments/cloudflare`. Para investigar un caso usar `node --test experiments/cloudflare/write.test.mjs` desde la raíz. La instalación limpia es necesaria una sola vez por cambio del lockfile.

## Mapa

- pull.test.mjs y worker.mjs mantienen el primer piloto limitado como control. El Worker ampliado se compone en server.mjs con access, read y write. El simulador de local.mjs enlaza únicamente 127.0.0.1 y no configura persistencia ni un destino de despliegue.
- schema.mjs y columns.mjs generan el esquema SQLite de pruebas. values.mjs conserva escala y microsegundos. read.test.mjs prueba descarga y reanudación. write.test.mjs cubre reenvío, carreras, restricciones y fallos transaccionales.
- offline.test.mjs cambia la dependencia del servidor en el proceso de prueba, conserva los casos originales de SyncEngine y traduce solo las consultas administrativas de preparación y comprobación. Simula dos versiones antiguas. Sin servicio SQL accesible por el cliente.
- access.test.mjs prueba permisos y sobres de claves. finance.test.mjs compara con PostgreSQL y Shared. workload.test.mjs mide el lector de catálogos. timing.test.mjs mide la cola y el reintento. measure.test.mjs recoge conteos de D1, tiempos y bytes JSON. cost.test.mjs documenta las hipótesis de facturación.
- [Informe y límites](../../docs/cloudflare/informe.md), [matriz](../../docs/cloudflare/inventario.md), [privacidad](../../docs/cloudflare/privacidad.md), [esquema](../../docs/cloudflare/datos.md) y [plan](../../docs/PLAN-CLOUDFLARE.md).

Mantener fuera de producción. Las identidades son opacas y simuladas, las bases efímeras, las respuestas privadas y las métricas locales. La app y la web conservan su conexión actual. No hay configuración de Wrangler, claves de cuenta, migraciones remotas ni acceso a archivos de usuarios.
