# DarkMoney Agent Guide

Guia obligatoria para agentes y programadores que modifiquen este repo. La prioridad es mantener los modulos de recurso con una plantilla comun, componentes genericos y reglas de negocio fuera del JSX.

## Comandos

- `npm run typecheck`: validacion principal antes de cerrar cualquier cambio TypeScript/React Native.
- `git diff --check`: validacion de whitespace antes de cerrar cambios.
- `npm run lint`: ejecutar si el repo tiene configuracion ESLint valida en ese entorno. Si falla por configuracion ausente, reportarlo sin bloquear el cambio.

## Git workflow

- **Un commit por unidad logica**, no un commit global con todo. Cada commit cuenta una sola historia: un fix, un refactor, un feature, un cambio de UX. Permite `git bisect`, revert quirurgico y sirve de checkpoint durante refactors largos.
- Antes de stagear: `git status` y agrupar archivos por tema. Por cada grupo: `git add <archivos especificos>` + `git commit -m "..."` + verificar `npm run typecheck`. Si rompe: arreglar antes del siguiente commit.
- Push al final (o cuando el usuario lo pida).
- Mensajes en imperativo con scope al inicio: `fix(snapshot): ...`, `feat(obligations): ...`, `chore(routes): ...`, `refactor(workspace-data): ...`.
- Evitar `git add -A` cuando hay varios temas mezclados; usa rutas explicitas.
- **Refactor multi-fase**: commitear checkpoint al final de cada sub-fase aunque sea WIP. Mensaje `wip(refactor-X): fase N - <que quedo listo>`. Esto protege contra perdida por `git checkout` / `git restore` accidental sobre trabajo uncommitted.
- **Excepciones donde un commit grande si aplica**: renames masivos automaticos (un solo tema), pasada de format/lint sobre todo el repo, setup inicial sin historia previa.
- Nunca usar `git checkout <file>` ni `git restore <file>` sobre archivos con trabajo uncommitted no respaldado. Revertir cambios especificos con edicion directa, o asegurar un commit checkpoint antes.

## Migraciones SQL

Toda migracion nueva en `supabase/migrations/` DEBE documentarse en `DATABASE_DICTIONARY.md` antes de cerrar la tarea. Esto incluye:

- Tablas nuevas: agregar seccion `### nombre_tabla` con descripcion, tabla de campos (Campo / Tipo / Nulo / Descripcion) e indices/unicos relevantes.
- Tipos enumerados nuevos: agregar bajo `## 4. Tipos enumerados`.
- Vistas nuevas: agregar a `## 6. Vistas de apoyo`.
- Cambios estructurales (columnas nuevas, renames, drops, cambios de tipo): actualizar la tabla afectada.

Si modificas el esquema sin actualizar el diccionario, la tarea no esta completa.

## Paquetes de la familia Dark

- Estándares de plataforma: **DarkFit para web y DarkMoneyApp para móvil**. Las extracciones hacia DarkCompanyUI conservan el diseño y la interacción de la app correspondiente.

- El diseño compartido y los starters se mantienen en [DarkCompanyUI](../DarkCompanyUI/), siguiendo su [guía común](../DarkCompanyUI/docs/APP_GUIDE.md). Los cálculos financieros permanecen en DarkMoneyShared.
- Select, sus hooks de presentación y los tokens neutros se consumen como paquetes versionados. Editar las fuentes en la biblioteca, incrementar la versión afectada y ejecutar `npm run pack:consumer -- ../DarkMoneyApp native`; después instalar y validar esta app. No editar node_modules ni archivos tgz.
- Los adaptadores locales conservan el host Modal, feedback y reglas de producto. No volver a introducir implementaciones locales de selección/búsqueda ya migradas. Verificar `node vendor/verify.mjs`, TypeScript y export móvil; registrar pruebas en teléfono por separado.

## Skills Del Repo

- `.agents/skills/darkmoney-resource-module/SKILL.md`: usar al crear o migrar pantallas tipo recurso, como cuentas, movimientos, contactos, créditos, deudas, presupuestos y suscripciones.
- `.agents/skills/darkmoney-module-audit/SKILL.md`: usar al auditar si un módulo respeta la plantilla, reutiliza componentes genéricos y no reintroduce UI duplicada.
- `.agents/skills/darkmoney-origin-back-navigation/SKILL.md`: usar al crear, revisar o corregir navegación de retroceso en módulos; asegura que cada pantalla vuelva al origen real y no siempre al dashboard.

## Plantilla De Modulo

Toda pantalla tipo recurso debe componerse con `ResourceModuleTemplate` y respetar este orden visual:

1. `header`: `ScreenHeader` y acciones globales.
2. `toolbar`: busqueda, filtros primarios y acciones de filtro/exportacion.
3. `activeFilters`: chips de filtros activos y accion de limpiar.
4. `context`: nota contextual solo si aporta informacion real.
5. `summary`: KPIs compactos del resultado actual.
6. `bulkActions`: acciones sobre seleccion multiple.
7. `list`: `ResourceSectionList`.
8. `fab`: accion primaria de creacion.
9. `overlays`: forms, sheets, modals, confirms y banners.

No crear otro orden salvo una razon funcional explicita. Si un modulo no usa algun slot, dejarlo vacio antes que inventar un layout propio.

## Componentes Genericos Obligatorios

- `HeaderActionGroup`: acciones del header, por ejemplo exportar CSV o abrir filtros avanzados.
- `FilterToolbar`: busqueda, filtros principales, acciones iconicas y filtros multiseleccionables.
- `ActiveFilterBar`: filtros activos removibles y limpiar todo.
- `ResourceContextNote`: texto contextual debajo de filtros activos, por ejemplo rango de fechas aplicado.
- `MetricSummaryBar`: barra compacta de resumen. Crear wrappers de dominio solo para labels y calculos.
- `BulkActionBar`: acciones masivas cuando existe seleccion multiple.
- `ResourceSectionList`: lista estandar. No usar `ResourceList`; fue eliminado.
- `ResourceSectionList`: tambien controla la animacion estandar de entrada de items. No envolver rows con `StaggeredItem` desde las pantallas.
- `ResourceCard`: base visual unica para cards de entidades.
- `SwipeActionRow`: acciones swipe. Debe envolver cards sin cambiar ancho.
- `FAB`: accion primaria flotante.
- `CurrencySelector`: selector de moneda soportada. No usar texto libre para moneda base.
- `useOriginBackNavigation`: hook estandar para volver desde pantallas abiertas por origen (`?from=more`, `?from=dashboard`, etc.). No usar `router.back()` directo en modulos abiertos desde `Mas`.

## Deslizamiento En iOS Al Cambiar De Modulo

Incidente del 2026-09-26: después de cambiar entre Movimientos y Cuentas y volver, deslizar una fila movía otra más abajo o dejaba de responder. **El toque normal abría el registro correcto.** El problema aparecía al cambiar de pestaña, aunque el swipe funcionase al abrir la app.

- **Mantener `detachInactiveScreens={true}` en `app/(app)/_layout.tsx`** (la forma abreviada `detachInactiveScreens` también vale). No volver a ponerlo en `false` como optimización. En iOS con Fabric, Gesture Handler, Reanimated y react-native-screens existe un fallo documentado de gestos al regresar a una pestaña con esa configuración.
- Desacoplar la pantalla nativa inactiva conserva sus componentes y estado React. No hace falta `false` para mantener el estado de los módulos.
- Si reaparece el síntoma «toque correcto, swipe sobre otra fila después de navegar», revisar primero esta configuración y el ciclo de vida de las pantallas antes de ajustar umbrales o reescribir `SwipeActionRow`.
- La corrección de navegación es `fea0ba31`. Tras recibirla por OTA, el usuario reportó el 2026-09-27 que «parece que ya funciona bien». Es una comprobación inicial en el iPhone; no una garantía para cualquier versión de las dependencias.
- Al modificar pestañas, listas o gestos, comprobar en iOS las filas 1, 2 y 4 antes y después de alternar Movimientos → Cuentas → Movimientos durante varios ciclos, con y sin scroll previo. La fila tocada y la desplazada deben coincidir. Revisar también fila abierta al salir, regreso desde segundo plano y conservación de filtros/scroll.
- **Las pruebas Jest con gestos simulados no verifican las coordenadas ni la asociación detector/vista nativa.** La primera corrección pasó 19 pruebas y el fallo seguía en el teléfono. Registrar por separado la validación automatizada y la prueba en dispositivo; si esta última no se pudo hacer, indicarlo.

Diagnóstico, referencias de las librerías y prueba completa: [docs/swipe-audit-2026-09-26.md](docs/swipe-audit-2026-09-26.md).

### Indicador de actualizar listas

El `RefreshControl` solo debe mostrarse tras el gesto de tirar de la lista. `ResourceSectionList` gestiona su estado con `useGestureRefresh`; las pantallas deben pasar un `onRefresh` que devuelva la promesa de actualización. No conectar `isLoading`, `isFetching`, `isRefetching` ni estados de mutaciones a `refreshing`: también cambian por actualizaciones automáticas al entrar, volver a la app o invalidar consultas, y pueden dejar el indicador visible sin gesto. Las actualizaciones automáticas siguen en segundo plano. El hook cierra el indicador a los 15 segundos si la petición se atasca. El Dashboard, que usa un `RefreshControl` propio, debe usar el mismo hook.

## Reglas De Arquitectura

- `app/*` orquesta estado, queries, callbacks y slots de la plantilla; no debe contener cards, rows o modals grandes inline.
- `components/ui/*` contiene componentes genericos sin dominio ni consultas.
- `components/domain/*` y `features/*/components/*` contienen wrappers finos de dominio sobre componentes genericos.
- `features/*/lib/*` contiene reglas puras, filtros, presenters y builders de secciones.
- `services/queries/*` contiene Supabase, React Query, mappers e invalidaciones.
- Los componentes visuales reciben datos listos; no consultan Supabase ni calculan reglas financieras complejas.

## Reglas Visuales

- Usar tokens de `constants/theme.ts`: `COLORS`, `GLASS`, `SPACING`, `RADIUS`, `FONT_FAMILY`, `FONT_SIZE`.
- No introducir colores hex, radios, sombras o fuentes inline sin justificacion.
- Las cards de todos los modulos deben compartir ancho base. No agregar `marginHorizontal` dentro de rows/cards; el espaciado horizontal pertenece a `ResourceSectionList` o al template.
- La seccion principal puede usar `headerVariant: "hidden"` si no hay agrupacion real. Secciones secundarias como archivadas deben usar variante visible o `divider`.
- Las labels largas de resumen deben usar copy compacto antes que romper la barra.

## Reglas De Filtros

- Usar filtros tipados, no strings sueltos.
- Si varios filtros pueden combinarse, usar multiseleccion y mostrar cada filtro en `ActiveFilterBar`.
- `FilterToolbar` emite cambios; no filtra internamente.
- `ActiveFilterBar` debe permitir remover un filtro individual y limpiar todos.
- `ResourceContextNote` no reemplaza filtros activos; solo explica el contexto actual.

## Reglas De Moneda

- La moneda base se elige con `CurrencySelector` desde `constants/currencies.ts`.
- Si se muestra comparacion de monedas, usar moneda base del usuario y `USD` como moneda de referencia por defecto.
- Sincronizar pares necesarios con `useSyncExchangeRatePairMutation` cuando aplique.
- Usar los tipos de cambio persistidos/sincronizados del modulo de tipo de cambio; no hardcodear PEN/USD.

## Checklist Antes De Cerrar

- La pantalla respeta el orden de `ResourceModuleTemplate`.
- Si el modulo se abre desde `Mas`, la ruta usa `?from=more` y el back usa `useOriginBackNavigation`.
- Si el modulo se abre desde `Mas`, debe existir como pantalla oculta dentro de `app/(app)` y registrarse en `app/(app)/_layout.tsx` con `href: null`, igual que `Presupuestos`.
- No hay listas nuevas fuera de `ResourceSectionList`.
- No hay animaciones manuales de items en pantallas de modulo; la animacion vive en `ResourceSectionList`.
- No hay cards nuevas que dupliquen `ResourceCard`.
- No hay acciones swipe nuevas fuera de `SwipeActionRow`.
- Si se tocaron pestañas, listas o gestos, se conserva `detachInactiveScreens` activo y se registra el resultado de la prueba de swipe tras cambiar de módulo en iOS (o que sigue pendiente).
- Los filtros aparecen en `FilterToolbar` y sus chips en `ActiveFilterBar`.
- El resumen usa `MetricSummaryBar` o un wrapper fino sobre ese componente.
- `npm run typecheck` pasa.
- `git diff --check` pasa.
