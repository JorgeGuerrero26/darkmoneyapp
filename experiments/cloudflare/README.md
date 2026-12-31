# Laboratorio local de sincronización de DarkMoney

Para medir el cliente actual frente a la conciliación opcional, seguir la [reproducción local de las pruebas de escala](../../docs/cloudflare/escala-supabase.md#reproducción-local). Los ensayos con 10.000, 50.000 y 100.000 movimientos y el límite de 500 MiB se ejecutan por separado de la verificación ordinaria.

Para separar el guardado, envío, lectura y confirmación en el mismo motor, usar los [comandos del ensayo de confirmación](../../docs/cloudflare/confirmacion-supabase.md#reproducción). El control de PostgreSQL 16 necesita la imagen local de Docker.

Para contrastar la omisión de identificadores de pagos frente a las lecturas separadas y conjuntas, consultar la [prueba de versiones del historial](../../docs/cloudflare/historial-suscripciones.md#reproducción). El selector del experimento es independiente de la configuración de Expo.

Solo datos sintéticos. Node 26.12.1 y npm 11.20.0 en Windows, con dependencias del proyecto móvil instaladas. Desde DarkMoneyApp ejecutar

```sh
npm ci --prefix experiments/cloudflare
npm run verify --prefix experiments/cloudflare -- --web
```

La opción --web requiere el repositorio hermano DarkMoney con sus dependencias instaladas. Se puede omitir para ejecutar en un checkout de móvil aislado. En PowerShell usar npm.cmd si los scripts están bloqueados. El laboratorio contiene sus propias dependencias de desarrollo. NODE_PATH solo aporta fake-indexeddb al proceso de pruebas web. El script parte de la raíz para que PGlite encuentre las migraciones de Supabase.

El verificador ejecuta aislamiento de presupuesto, los 66 escenarios del motor con PostgreSQL, pruebas de catálogo y movimientos, 14 programas de cuentas, dashboard y paridad en resolución bundler, todas las pruebas de este laboratorio y, con --web, doce suites web. Para repetir solo el laboratorio usar `npm test --prefix experiments/cloudflare`. Para investigar un caso usar `node --test experiments/cloudflare/write.test.mjs` desde la raíz. La instalación limpia es necesaria una sola vez por cambio del lockfile.

## Repetir la fase B

Se necesita Docker local con contenedores Linux y la rama web `codex/cloudflare-fase-b` en el directorio hermano `DarkMoney-cloudflare-b`. Si ya existe esa copia no se vuelve a crear. Para prepararla en un equipo que tenga los commits web locales, desde DarkMoneyApp se puede ejecutar

```sh
git -C ../DarkMoney worktree add --detach ../DarkMoney-cloudflare-b 99d3d21
npm ci --prefix ../DarkMoney-cloudflare-b
```

La primera ejecución puede descargar las imágenes `postgres:16-alpine`, `supabase/gotrue:v2.200.0`, `axllent/mailpit:v1.27.8` y `curlimages/curl:8.16.0`. Para probar sin conexión, tener esas imágenes y las dependencias instaladas de antemano. Usar un contexto Docker local. El entorno de Auth crea una red interna temporal, sin puertos publicados. El Worker y el control de rendimiento solo escuchan en 127.0.0.1 y usan puertos efímeros. No se necesita cuenta de Cloudflare, Supabase remoto ni archivo .env.

```sh
npm run test:b --prefix experiments/cloudflare
# Para medir de nuevo solo la variante HTTP con los demás procesos de prueba detenidos
node --test --test-name-pattern="paired HTTP" experiments/cloudflare/phase-b/performance.test.mjs
# Confirmación con reserva agrupada e historial poblado, en serie
node --test --test-concurrency=1 --test-name-pattern="grouped reservations|paired HTTP subscription" experiments/cloudflare/phase-b/performance.test.mjs experiments/cloudflare/phase-b/subscriptions.test.mjs
```

En la medición del 31 de diciembre se ejecutó el último comando con la referencia local `b35e37e0` y con `833245ed`. El campo `dbCalls` cuenta llamadas del Worker a D1 y `queries` cuenta sentencias. La prueba de historial comprueba 600 pagos ficticios con la misma hora y un pago de otro espacio. Valida paginación, cambios, bajas, revocación y decimales exactos contra PostgreSQL. La referencia registra el consumo inicial y la versión optimizada comprueba que se haga una sola llamada por página.

Las dos pruebas HTTP de performance.test.mjs separan el tiempo de confirmación por envío, descarga de cambios, historial de suscripciones y tiempo fuera del transporte. Verifican las tres llamadas en orden para este conjunto de datos. El diagnóstico da la mediana y el p95 en milisegundos por etapa, además de las medias en `confirmMeanMs`. Para estimar la contribución de cada etapa a la diferencia entre motores se restan las medias. Los percentiles de cada etapa pueden corresponder a vueltas distintas.

Para repetir con 10.000 pagos ficticios se puede usar PowerShell desde la raíz. El primer recorrido pasa de 12 páginas de 50 pagos a 10 páginas de 1.000 como en el móvil. Las dos series de tiempos mantienen 100 repeticiones y límite de 50. Se registra el tamaño de la lista de identificadores y los bytes de las respuestas HTTP en ambos motores.

```powershell
$env:DARKMONEY_LAB_LARGE_HISTORY = "1"
try {
  node --test experiments/cloudflare/phase-b/subscriptions.test.mjs
} finally {
  Remove-Item Env:DARKMONEY_LAB_LARGE_HISTORY
}
```

El comando B ejecuta los archivos en serie. Informa de fallos de integridad y de las latencias observadas. Que terminen las pruebas funcionales no implica que se cumpla la mejora del 30 %. Para comprobar el criterio ver el [informe B](../../docs/cloudflare/fase-b.md), la [medición](../../docs/cloudflare/medicion-b.md) y el [ensayo de retorno](../../docs/cloudflare/retorno-b.md).

## Mapa de la fase A

- pull.test.mjs y worker.mjs mantienen el primer piloto limitado como control. El Worker ampliado se compone en server.mjs con access, read y write. El simulador de local.mjs enlaza únicamente 127.0.0.1 y no configura persistencia ni un destino de despliegue.
- schema.mjs y columns.mjs generan el esquema SQLite de pruebas. values.mjs conserva escala y microsegundos. read.test.mjs prueba descarga y reanudación. write.test.mjs cubre reenvío, carreras, restricciones y fallos transaccionales.
- offline.test.mjs cambia la dependencia del servidor en el proceso de prueba, conserva los casos originales de SyncEngine y traduce solo las consultas administrativas de preparación y comprobación. Simula dos versiones antiguas. Sin servicio SQL accesible por el cliente.
- access.test.mjs prueba permisos y sobres de claves. finance.test.mjs compara con PostgreSQL y Shared. workload.test.mjs mide el lector de catálogos. timing.test.mjs mide la cola y el reintento. measure.test.mjs recoge conteos de D1, tiempos y bytes JSON. cost.test.mjs documenta las hipótesis de facturación.
- [Informe y límites](../../docs/cloudflare/informe.md), [matriz](../../docs/cloudflare/inventario.md), [privacidad](../../docs/cloudflare/privacidad.md), [esquema](../../docs/cloudflare/datos.md) y [plan](../../docs/PLAN-CLOUDFLARE.md).

Mantener fuera de producción. Las identidades de A son simuladas. B también comprueba sesiones reales de un GoTrue efímero con usuarios ficticios. Las bases son efímeras, las respuestas privadas y las métricas locales. La app y la web conservan su conexión actual por defecto. No hay configuración de Wrangler, claves de cuenta, migraciones remotas ni acceso a archivos de usuarios.
