# Resultado: base reutilizable de la familia Dark

Cierre de código: 2026-11-29. Plan e inventario iniciales del 2026-11-25.

## Base inicial (0.5.0)

- [DarkCompanyUI](../../DarkCompanyUI/) mantiene cuatro paquetes 0.5.0: tokens,
  core, UI web y UI nativa. Los valores originales del tema móvil se conservaron.
- Se extrajeron 37 módulos nativos de controles, formularios, hojas, listas y
  swipe; además, hooks de teclado, animación y refresco por gesto. Los componentes
  de la app son reexports o adaptadores finos.
- Se extrajeron 20 módulos de UI web de DarkFit, incluidos soporte de overlays y
  tonos. La biblioteca también exporta la plantilla de módulos por slots.
- Select conserva number/string/null, metadatos buscables y el Modal anfitrión.
  El contrato de familia añade búsqueda desde ocho opciones, grupos, estados y
  multiselección. Las reglas y efectos de los campos pertenecen a la app.
- El feedback de formularios comparte su coordinación visual; DarkMoney inyecta
  la descripción y asignación de errores. La biblioteca no importa sus servicios.
- Core comparte filtrado, calendario, una primitiva de timeout con fábrica de
  errores del host y la resolución pura de swipe. La implementación de esta última
  se comparó con el original y es idéntica.
- Los paquetes se distribuyen en vendor como tgz versionados, con SHA-256 y
  comprobación en CI. Los builds no necesitan una carpeta hermana ni un token del
  registro privado. El flujo privado de publicación sigue disponible, por separado.
- El generador crea proyectos web y móviles independientes con marca e IDs
  configurables, guía, CI y ejemplo local de recurso: buscar, filtrar, crear,
  editar, archivar y restaurar. Rechaza destinos no vacíos e identificadores inválidos.

## Crear una app

Desde [DarkCompanyUI](../../DarkCompanyUI/):

```bash
npm run create:app -- web ../DarkExample --slug dark-example --name "Dark Example"
npm run create:app -- native ../DarkExampleApp --slug dark-example-app --name "Dark Example" --id com.example.darkexample
```

Instalar dependencias, revisar la marca/identificadores y guardar el lock del
proyecto generado. El ejemplo es local y pierde sus cambios al recargar; conectar
el backend y su dominio es trabajo del producto que se cree.

## Límites conservados

[DarkMoneyShared](../../DarkMoneyShared/) conserva el dominio financiero. Auth,
usuarios, proyectos de datos, reglas de cuotas, rutas de producto y tablas offline
no se unificaron. En la fase inicial los calendarios móviles seguían locales; la fase 0.6.0 extrae su presentación y conserva la política de fechas de DarkMoney en adaptadores. Los controles sin uso demostrado tampoco se publican como
componentes de familia por el solo hecho de ser genéricos.

No se copiaron claves, IDs de EAS/Supabase, datos ni canales OTA a los starters.
No se aplicaron migraciones de base de datos. La publicación de paquetes al
registro, una OTA y un despliegue web son pasos de release separados de esta migración.

## Validación

| Ámbito | Resultado |
|---|---|
| Biblioteca | Typecheck web/nativo; 21 pruebas de core/tokens, 2 del generador y comprobación de fronteras pasaron. |
| DarkMoneyApp 0.5.0 | Typecheck; 253 suites / 1.964 pruebas Jest pasaron. Se usó --forceExit por handles de la suite general; se registra para no confundir cierre del proceso con ausencia de recursos abiertos. |
| DarkFit 0.5.0 | Typecheck/build de producción y 39 suites / 259 pruebas pasaron. |
| Starter web generado | Instalación independiente, TypeScript/build y flujo en navegador: crear, buscar, editar, archivar, filtrar y restaurar. |
| Starter móvil generado | Instalación independiente, TypeScript y exportaciones iOS/Android pasaron. |
| DarkMoneyApp empaquetado | Exportaciones iOS/Android con los paquetes finales pasaron. |
| Compatibilidad visual | Comparación de todos los exports del tema antes/después: mismos valores. No equivale a una comparación de píxeles en dispositivo. |
| Swipe | Modelo puro idéntico y pruebas de ciclo de vida pasaron; prueba física pendiente. |

Las pruebas de fuentes y auditorías de componentes ahora comprueban los exports
importados o siguen la implementación instalada; no suponen que el código esté
escrito dentro del adaptador local. Se corrigió también el desmontaje de un
diálogo en tests que dejaba vivo el temporizador de su botón.

## Pendiente antes de entregar una actualización al teléfono

- Probar iOS/Android reales: hojas, selector dentro de formulario, teclado,
  foco y accesibilidad, guardado/cancelación y retorno por origen.
- Mantener detachInactiveScreens y ejecutar la [prueba de swipe](swipe-audit-2026-09-26.md):
  filas 1, 2 y 4 antes/después de varios ciclos de pestañas, con/sin scroll,
  fila abierta y regreso desde background; conservar filtros y scroll.
- Decidir y ejecutar el release de cada consumidor por separado. Esta entrega
  comprueba código y paquetes; no confirma una OTA instalada ni una web desplegada.

Los avisos existentes de dependencias y tamaño de chunks no se trataron mediante
actualizaciones generales ajenas a esta migración. El lint global termina con
34 errores de reglas no configuradas en otros tests. La pasada dirigida de UI,
adaptadores y pruebas de esta unidad no produjo errores; mostró tres advertencias
de dependencias de efectos en ActivityNotice/BiometricLock, que no se modificaron.
Typecheck, pruebas y diff --check pasaron.

## Modularización adicional (0.6.0, 2026-11-29)

Estándares confirmados: **DarkFit para web y DarkMoneyApp para móvil**. La biblioteca registra esta decisión en AGENTS y APP_GUIDE; las apps conservan sus reglas de producto.

- Seis módulos de fecha/hora extraídos: DateTimeCalendar, DatePickerSheet, DatePickerInput, FormDateRow, DateTimeSheet y TimePickerInput. DarkMoney proporciona todayPeru y conserva los hosts Modal. El calendario nativo y el web mantienen cuadrículas y copy propios.
- Se extrajo el feedback activo de components/DarkMoneyToast.tsx, junto con provider, UndoNotice, ActivityNotice, OfflineNotice, PendingSyncMeta y SyncStatusLine. El antiguo components/ui/Toast.tsx no es el renderer montado en la raíz y no se convirtió en un segundo estándar.
- ScreenHeader comparte presentación y recibe slots. Las consultas de plan, sincronización y hápticos se conservan en la app.
- Core comparte FormFieldRule y validaciones básicas, concurrencia acotada, cola acotada y limitación de logs. Los importes, la selección de cuentas y el transporte de logs conservan reglas locales. DarkFit consume la misma cola y limitador, eliminando las copias.
- La biblioteca contiene 50 módulos nativos inventariados y organiza ambas plataformas en primitives/forms/feedback/overlays/resources/navigation/charts, conservando imports de compatibilidad. Los tokens generales y la extensión opcional de nutrición están separados; DarkFit activa esa extensión en Tailwind.
- Los starters ejercitan los paquetes: móvil con encabezado, fecha opcional, reglas y ToastProvider; web con ToastProvider de DarkFit. No hay credenciales o servicios compartidos.

| Verificación 0.6.0 | Resultado |
|---|---|
| Biblioteca | TypeScript web/nativo; 38 pruebas core/tokens; 2 del generador; fronteras: pasan. |
| DarkMoneyApp | TypeScript; 253 suites/1.964 pruebas existentes y 5 nuevas de composición: pasan. Se mantiene --forceExit por handles de la suite. |
| Integración móvil dirigida | 19 pruebas: fecha con referencia del host, cancelación/limpieza, metadatos, offset del aviso, callback actual de deshacer y adaptadores existentes: pasan. |
| DarkFit | TypeScript, 39 suites/259 pruebas y build: pasan. |
| Consumo reproducible | Archivos 0.6.0, SHA-256, instalación y locks actualizados en las dos apps. |
| Starters nuevos | Instalación independiente; TypeScript en ambos; build web y exports iOS/Android nativos: pasan. |
| Navegador del starter web | Crear/guardar con aviso Guardado, buscar, archivar, filtrar y restaurar: verificado. |
| Export de DarkMoneyApp | iOS/Android: pasa. |
| Lint | Archivos modificados sin errores ni advertencias. Global: 34 errores previos de import/first no configurado y 426 advertencias. |

Pendiente de QA física: calendario/horas, Modal dentro de formularios, teclado, avisos/deshacer, VoiceOver/TalkBack, encabezados y el protocolo de swipe tras alternar pestañas. No se cambió detachInactiveScreens. No se publicó OTA, paquete al registro, despliegue web ni migración SQL.

Los adaptadores financieros, autenticación/biometría, consultas de planes, workspace, transporte y datos offline siguen perteneciendo a las apps. Esto completa los bloques de esta fase; cualquier nueva extracción debe demostrar reutilización y conservar el estándar de su plataforma.

## OTA para prueba en teléfono (2026-11-30)

Publicada desde main, commit `322a800e`, al canal y rama EAS preview. Expo confirmó ambos grupos con iOS y Android:

- Runtime 1.3.0: [5c426ba0](https://expo.dev/accounts/adriangmori/projects/darkmoney/updates/5c426ba0-29cc-46ae-b0d5-ce1710933a1a).
- Runtime 1.2.0: [690e8397](https://expo.dev/accounts/adriangmori/projects/darkmoney/updates/690e8397-a5cb-40a3-9cf7-b4e6b59ae78b).

Pasaron las cinco pruebas del publicador y la validación del paquete de cada plataforma: pantallas principales, 32 fuentes y 63 recursos. El publicador conservó app.json en 1.3.0. No se publicaron runtimes 1.0.9/1.1.0. La instalación y las interacciones en el teléfono siguen pendientes de la comprobación del usuario.

## Contratos móviles neutrales (0.7.0, 2026-12-01)

Se completaron los bloques adicionales de DarkMoneyApp conservando el estándar móvil:

- SmartSuggestion y su espera pasan a feedback; la recomendación y el feedback háptico de producto se inyectan desde la app.
- ErrorBoundary recibe onError; DismissibleNotice recibe mensaje/onDismiss. Los servicios y el significado de las notificaciones quedan locales.
- La presentación PRO usa FeatureNoticeContent/Actions/Sheet y FeatureBadge. DarkMoney proporciona sus nombres, copy, colores, navegación y callbacks; la biblioteca no contiene permisos ni nombres de planes.
- NetworkStatusBanner comparte únicamente presentación, animación y medición. El host conserva queries, familias bloqueadas, tiempos de aviso, logging y política offline. La altura se libera al ocultar o desmontar el aviso.
- ContextSelector recibe opciones genéricas y un host de presentación. La app conserva Modal, roles, tipos de workspace y cambio de espacio. Se preservan IDs numéricos/string sin convertirlos.
- useHaptics y useAfterFirstPaint comparten solo el runtime nativo. confirmPendingWrite comparte el bucle de confirmación; claves, backoff, deadlines y reconocimiento de códigos del backend siguen en DarkMoney.

La biblioteca inventaría 56 módulos de presentación nativa, mantiene sus exports anteriores y refuerza las fronteras: sin imports de stores, clientes de datos o routers de producto, sin imports relativos que escapen del paquete y sin mezclar runtimes de plataforma. El starter nativo usa ErrorBoundary sin configurar logging ni servicios.

Los paquetes 0.7.0 están instalados con locks y SHA-256 actualizados. DarkFit solo recibe la actualización compatible de dependencias; su UI conserva el estándar web existente.

| Verificación 0.7.0 | Resultado |
|---|---|
| Biblioteca | TypeScript web/nativo; 43 pruebas core/tokens; 6 pruebas de generador/fronteras: pasan. |
| DarkMoneyApp | TypeScript; 255 suites / 1.979 pruebas: pasan. Se mantiene --forceExit por los handles existentes de la suite. |
| Nuevos contratos nativos | 10 pruebas sin providers de producto: sugerencias y limpieza de timer, recuperación de errores, copy/acciones, IDs de contexto, host, medición y limpieza de banner, hápticos y cancelación de tareas de interacción. |
| Confirmación de guardados | Regresiones existentes de transporte ambiguo, backoff, deadline y backend en arranque: pasan; sin consultas reales ni cambios de esquema. |
| DarkFit | TypeScript, 39 suites / 259 pruebas y build: pasan. |
| Starters independientes | Instalación y TypeScript en ambos; build web y exports iOS/Android móviles: pasan. |
| App móvil | Export iOS/Android y verificación de integridad de vendor: pasan. |
| Regresiones adicionales de CI | 66 pruebas offline con PostgreSQL local y SQLite en memoria; 5 pruebas del publicador OTA: pasan. |
| Lint | Archivos modificados sin errores ni advertencias; global conserva 34 errores previos de reglas no configuradas y 426 advertencias. |

Esta fase no publica otra OTA ni modifica datos o esquema. La OTA del apartado anterior corresponde a 0.6.0. Queda pendiente QA física de sugerencias, error/reintento, aviso PRO, selector de workspace y convivencia del banner de red con los avisos; mantener el protocolo de swipe al comprobar los módulos. No se modificó detachInactiveScreens ni el gesto de las filas.

## OTA 0.7.0 publicada (2026-12-01)

Publicada desde main, commit `5c3b25d0`, en canal/rama EAS preview. Expo confirmó ambos grupos para iOS y Android:

- Runtime 1.3.0: [f8a583c6](https://expo.dev/accounts/adriangmori/projects/darkmoney/updates/f8a583c6-4bec-4e5f-bbbb-11a56b8ceec6).
- Runtime 1.2.0: [eab00cb9](https://expo.dev/accounts/adriangmori/projects/darkmoney/updates/eab00cb9-499b-48c9-ba7b-3008a2803168).

Pasaron las cinco pruebas del publicador y la validación de ambas plataformas en cada export: pantallas requeridas, 32 fuentes y 63 recursos. app.json volvió intacto a 1.3.0. No se publicaron runtimes 1.0.9/1.1.0. La instalación y QA física siguen pendientes de la prueba del usuario.

## Cierre de modularización móvil

El [inventario de cierre](DARK_FAMILY_FINAL_AUDIT.md) registra la disposición de los candidatos restantes, la validación y la QA física. La distribución usa Core/Web 0.8.0, Native 0.8.1 y Tokens 0.7.0. Los paquetes se instalaron desde archivos versionados generados por la biblioteca.

### OTA de la modularización móvil (2026-12-01)

Publicada desde `main`, commit `a5342fd8`, al canal y rama `preview`. Expo confirmó iOS y Android en ambos runtimes.

- [Runtime 1.3.0](https://expo.dev/accounts/adriangmori/projects/darkmoney/updates/f364739f-7b76-4c81-98b3-ee111321adbc)
- [Runtime 1.2.0](https://expo.dev/accounts/adriangmori/projects/darkmoney/updates/f6cb30cf-0056-47f2-9c3e-903254eb739f)

Pasaron las cinco pruebas del publicador y la validación de rutas requeridas, 32 fuentes y 63 recursos por plataforma y runtime. El SHA-256 de `app.json` coincidió antes y después de publicar. El 4 de diciembre de 2026, el usuario confirmó que probó la OTA en su teléfono y que funcionó bien.

## Segunda auditoría y adopción 0.9.0 (2026-12-07)

Se consolidaron el host de los modales de Analítica, los selectores de monedas y detección, la lista completa de movimientos de un presupuesto, las hojas de asociación de cuentas y la presentación de apariencia y comprobantes. DarkCompanyUI reforzó la comprobación de fronteras y ambos consumidores actualizaron sus paquetes distribuidos. La validación de software y el protocolo de prueba física de esta tanda constan en la [auditoría de cierre](DARK_FAMILY_FINAL_AUDIT.md#seguimiento-de-la-segunda-auditoría-2026-12-07).

### OTA de la segunda auditoría (2026-12-07)

Publicada desde `main`, commit `4f92369d`, al canal y rama `preview` para iOS y Android.

- [Runtime 1.3.0](https://expo.dev/accounts/adriangmori/projects/darkmoney/updates/1f8d7820-85d3-475a-ad17-af48e416631f)
- [Runtime 1.2.0](https://expo.dev/accounts/adriangmori/projects/darkmoney/updates/db019c21-7b7a-4b7f-a5e5-c10f62d56dfa)

Pasaron las cinco pruebas del publicador y la validación de rutas, 32 fuentes y 63 recursos por plataforma en ambos runtimes. `app.json` conservó su SHA-256. La prueba de esta OTA en teléfono sigue pendiente.
