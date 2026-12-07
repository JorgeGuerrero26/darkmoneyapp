# Cierre de modularización de DarkMoneyApp

Se revisaron los componentes, rutas, formularios, hooks, utilidades y tema del árbol móvil. Para comprobar desuso se siguieron imports, reexports, imports dinámicos y entradas de Expo Router en el código versionado. La existencia de un import desde otro archivo huérfano no cuenta como uso en la app. DarkMoneyApp sigue siendo la referencia de diseño móvil y DarkFit la web.

## Presentación compartida y adaptadores

| Candidato | Resolución y responsabilidad restante |
| --- | --- |
| `AmountDisplay` | `NumericText` dibuja las partes de la cifra y la variante plana. DarkMoney mantiene moneda, formato Hermes, privacidad, tonos y signos financieros. |
| `CurrencyInput` | `NumericInput` conserva tamaños, TextField, ref, foco, teclado, feedback y agrupación al salir del campo. DarkMoney aplica las restricciones de 12 enteros y dos decimales, la normalización al salir, el símbolo y las etiquetas accesibles. |
| `SuccessGlow` | La biblioteca anima el borde y tinte a partir del identificador del evento y el color. DarkMoney aporta el evento de su store. Se mantienen 90 ms de entrada, 60 ms de pausa, 380 ms de salida y paso de toques. |
| `PlanStatusBadge`, `ProFeatureSheet` | `FeatureBadge` comparte la presentación de distintivo. Los nombres, consulta de entitlement, copy y rutas pertenecen a DarkMoney. |
| `AiQuotaWarningBanner`, `BusinessDateNotice` | `AdvisoryNotice` comparte icono, texto y acción en las variantes de banner y formulario. Cuotas, umbrales, feriados y fecha sugerida permanecen en los adaptadores. |
| `BiometricLock` | `LockOverlay` presenta icono, progreso, error y botón. El adaptador conserva AppState, sesión, selección del método y el prompt del sistema. |
| `FormFirstRunHelp` | `FormHelp` monta el contenido y disparador. `useFirstRunHelp` recibe callbacks de persistencia. Las claves, el almacenamiento y el texto se definen en la app. |
| `DayOfMonthSheet` | `ChoiceGrid` dibuja las opciones. El host conserva su hoja, los 31 días y la regla de meses cortos. |
| Filtro de notificaciones, moneda/zona/workspace en Ajustes y `SelectSheet` | Las tres presentaciones usan `ChoiceRow`. Ajustes usa también `SettingsGroup` y `SettingsRow` para filas interactivas o con controles propios. El producto conserva las opciones, roles y métodos de guardado. |
| Hojas del día, analítica de obligaciones y asociación de crédito/deuda | `DismissibleSheetSurface` dibuja el fondo, blur opcional y panel. Cada host conserva su Modal, la zona de arrastre y el scroll o lista virtualizada. |
| `groupAmountDigits`, `firstMeaningfulText`, coalescencia de tareas | Core contiene la implementación neutral. Los nombres ya importados en DarkMoney siguen disponibles. React Query, claves y tiempos de invalidación se definen en la app. |
| Tema | La app consume las fuentes, escala, espaciado, radios y valores compartidos desde Tokens. La paleta financiera y las extensiones de dashboard y plan conservan la semántica de DarkMoney. |

## Código retirado

- `Toast` de `components/ui`, `ResourceDetailSheet`, `OptionCardGroup` y `EmptyRequirementCard` carecían de consumidores. El toast montado usa el proveedor compartido vía `DarkMoneyToast`.
- Las dos `MetricSummaryCard`, `FlowKpiRow`, `MiniBarChart` y `ModeToggle` pertenecían a versiones anteriores del dashboard. El dashboard actual ya usa su resumen aprobado. Las listas usan `MetricSummaryBar`.
- `DetailQuickActions` solo tenía como consumidor `ContactDetailQuickActions`, que nunca se monta en el detalle vigente. Se retiraron ambas. La base activa para acciones de detalle es `DetailActionBar`.
- `AccountPicker` y `MovementChipPickers` eran alternativas antiguas a los selectores migrados. El flujo vigente utiliza `SearchableSelectSheet`, que delega búsqueda y selección en la biblioteca.
- `BudgetAnalyticsModal` quedó sin referencias tras el cambio al detalle de presupuesto. `useSwipeTab` no estaba conectado a las pestañas actuales.

## Revisión transversal

| Área | Clasificación y criterio |
| --- | --- |
| Controles base | `ActiveFilterBar`, `AnalyticsRow`, `Badge`, `Button`, `Card`, `DetailFieldRow`, `DetailTabs`, `EmptyState`, `FAB`, `HeaderActionGroup`, `Input`, `PendingSyncMeta`, `PillSelector`, `ProgressBar`, `SafeBlurView`, `SegmentedControl`, `Skeleton`, `StaggeredItem`, `TextField` y `RingChart`/ `SparkLine` reexportan la implementación de familia. |
| Recursos | Movimientos, Cuentas, Créditos y Deudas, Presupuestos, Contactos, Categorías, Suscripciones, Ingresos recurrentes, Tipos de cambio, Tipos de gasto y Notificaciones usan los slots y controles compartidos. Las filas locales calculan títulos, importes, estado, acciones, menús, moneda y alcance del producto. La lista de asociación de deuda es contenido de un selector de detalle. Las listas de bienvenida y chat tienen interacciones propias. |
| Formularios y ayudas | `FormFeedback`, `FormSheetScaffold`, `FormOptionRow`, `InlineFormSheet`, `SearchableSelectSheet`, `CurrencySelector` y los campos de fecha/hora se apoyan en familia. Los formularios adaptan validación financiera, opciones de catálogo, hosts iOS y copy. El adaptador local de hora queda disponible como fachada del contrato migrado. |
| Avisos y encabezados | `DarkMoneyToast`/ `UndoBanner`, `ActivityNotice`, `ErrorBoundary`, `SmartSuggestion`, `NotificationReasonBanner`, `OfflineBanner`, `ScreenHeader` y `WorkspaceSelector` conectan copy, controles, medición o eventos ya compartidos a los proveedores locales. |
| Navegación y gestos | `useOriginBackNavigation` y el mapa de rutas de Más pertenecen al producto. Los flujos existentes siguen pasando el origen. Las rutas de módulos de Más conservan el registro oculto. El layout mantiene `detachInactiveScreens`. El hook de refresco por gesto, la animación de filas y `SwipeActionRow` siguen en familia. |
| Gráficas y paneles | Los segmentos, tendencias, comparaciones y períodos de Cuentas, Dashboard y Analítica dependen de saldos, moneda o reglas de proyección. Usan bases de familia cuando coincide su diseño. Composiciones financieras históricas de Dashboard Simple, el detalle antiguo de Contactos y subgráficas de Cuenta quedan registradas como código de producto sin ruta activa. Carecen de una UI de familia candidata adicional. |
| Hooks y utilidades | Los hooks de hápticos, teclado, entrada de hojas, refresco por gesto y posprimer render delegan en nativo. Confirmación de escrituras, concurrencia, cola y rate limit delegan en Core. `useCalendarDay`, el guard de módulos opcionales, estado de red, adaptación de zona, formatos, CSV, clasificación y orden dependen de políticas o integraciones de DarkMoney. |
| Datos y finanzas | Auth, biometría, Supabase, roles, permisos, cuota/entitlement, notificaciones, reglas offline y registro se mantienen en la app. Cálculos financieros comunes son responsabilidad de DarkMoneyShared. Core desconoce React y los runtimes de plataforma. |

El [inventario nativo de la biblioteca](../../DarkCompanyUI/docs/NATIVE_COMPONENTS.json) registra el origen y la implementación de los controles. La [guía común](../../DarkCompanyUI/docs/APP_GUIDE.md) describe sus contratos, distribución y mantenimiento.

La revisión de código de producto sin ruta activa incluyó `AnalyticsApprovalSheet`, `AnalyticsInsightCards`, `AnalyticsInstallmentGrid`, `AccountMovementRow`, `AccountSparkline`, `BalanceEvolutionChart`, `InstitutionAvatar`, `BudgetSummaryBar`, `ContactDetailFinancials`, `ContactDetailProgrammed` y `ContactDetailRelationCard`. También incluyó composiciones financieras de una versión anterior del dashboard, como `AccountsBreakdown`, `AccountsScroll`, `BudgetsSection`, `CategoryComparison`, `ChronologyStrip`, `FutureFlowPreview`, `HeroCard`, `LeadersRow`, `MacroContextCard`, `ReviewInbox`, `SavingsTrendCard`, `SpendTypeMixCard`, `UpcomingSection` y `UrgentAlertsCard`. Sus contratos dependen del producto. Las fachadas locales de `TimePickerInput` y `useKeyboardHeight` apuntan a las implementaciones canónicas. `useActiveWorkspace` y `useDismissedDashboardAlerts` pertenecen a los flujos de sesión y avisos de DarkMoney.

## Distribución y validación

Core y UI web 0.8.0, UI nativa 0.8.1 y Tokens 0.7.0. Los consumidores usan los archivos generados por `pack:consumer`, con lock e integridad SHA-256. El starter móvil usa un número de referencia, fecha opcional y confirmación visual con datos locales. El starter web conserva los controles y el flujo de DarkFit.

| Ámbito | Evidencia local |
| --- | --- |
| DarkCompanyUI | TypeScript web y nativo, 43 pruebas de Core/Tokens, 6 pruebas de generación y fronteras. |
| DarkMoneyApp | TypeScript, verificación SHA-256, exports iOS y Android, 256 suites y 1.982 pruebas Jest. Las tres pruebas nuevas cubren escala visual y representación de texto enmascarado, edición agrupada, ref y accesibilidad, y pulso por evento. Jest conserva el cierre forzado por los handles abiertos de la suite. |
| CI adicional móvil | 66 pruebas de escritura y sincronización offline en bases locales, 5 pruebas de validación de export OTA y los 5 checks Deno del workflow. |
| DarkFit | TypeScript de React 18, integridad, 38 suites con 245 pruebas, build Vite y 13 checks Deno. La adopción se integró en `main` el 4 de diciembre de 2026, en el commit `bdfbd07`. El commit de búsqueda de alimentos se conservó en la rama local. |
| Starters nuevos | Instalación independiente, integridad y TypeScript en ambos. Build web y exports iOS/Android. En Chrome a 1280 y 1440 px pasaron creación, aviso de guardado, búsqueda, edición, archivo y restauración. |
| Paridad | Los exports del tema móvil son idénticos a los del commit base. Core y Tokens tienen los mismos SHA-256 en los dos consumidores. `git diff --check` pasa en los tres repositorios. |

El lint global conserva los 34 errores de configuración de `import/first` registrados en la migración anterior. La comprobación adicional `check:no-hex` detecta tres literales presentes en el commit base, en `spendTypeMix.ts`, `SplitCategoriesSheet.tsx` y `app/budget/[id]/movements.tsx`.

## QA física

El 4 de diciembre de 2026, el usuario confirmó que probó la OTA de `preview` en su teléfono y que funcionó bien. Se registra como una prueba general de funcionamiento. [Registro de publicación](DARK_FAMILY_MIGRATION_RESULT.md#ota-de-la-modularización-móvil-2026-12-01)

La matriz de pruebas dirigidas cubre edición en mitad de la cifra, foco programático, teclado, VoiceOver/TalkBack, mensajes de error, reautenticación y hosts de las hojas. Para los gestos en iOS, la referencia es el [protocolo de swipe](swipe-audit-2026-09-26.md) con filas 1, 2 y 4 tras varios ciclos Movimientos → Cuentas → Movimientos, con y sin scroll, fila abierta y regreso desde segundo plano.

## Seguimiento de la segunda auditoría (2026-12-07)

| Hallazgo | Implementación |
| --- | --- |
| Capas de Analítica de obligaciones | Menú del evento, visor, asociación de cuenta y confirmación se presentan dentro del mismo `Modal`. El cierre del host actúa primero sobre la capa activa. El visor puede volver a las acciones del evento conservando su selección. |
| Movimientos de Presupuestos | La lista completa se virtualiza con `ResourceSectionList`. Conserva el encabezado con ritmo, los subtotales por día, la expansión y las rutas de origen. La vista previa usa la misma fila `ResourceValueRow`. |
| Selectores propios | Tipos de cambio usa `InlineSelectField` y conserva el campo manual de tres caracteres y la exclusión de la moneda opuesta. Detección de notificaciones usa `SelectSheet` en su modal centrado y conserva nombre, moneda y selección por ID. |
| Asociación duplicada | Detalle y Analítica montan `ViewerLinkAccountSheet` y comparten selección, validación y presentación de la proyección. Los importes, reglas de cuenta y contexto de obligación se calculan en DarkMoney. |
| Apariencia y comprobantes | DarkCompanyUI contiene la cuadrícula de apariencia, miniaturas, progreso, opciones de origen y el visor con zoom. `SheetOverlay` evita presentar otra hoja nativa al añadir o quitar un adjunto desde un formulario. Los permisos, URLs firmadas, subida, borrado, invalidación y copias siguen en el producto. |
| Utilidades y fronteras | Core comparte `capitalizeFirst` en las etiquetas de UI. La copia del estado offline conserva su formateador local para el runner CommonJS. El detector de dependencias analiza el AST y cubre importación dinámica y `require()`. |

Core, UI nativa y UI web pasan a 0.9.0. Tokens conserva 0.7.0. DarkMoneyApp y DarkFit consumen archivos generados por el flujo de empaquetado, con lock e integridad SHA-256.

### Verificación de esta tanda

- DarkMoneyApp pasó TypeScript, las 260 suites y 1.995 pruebas Jest, las 66 pruebas offline y las 5 del publicador OTA. Las pruebas nuevas abarcan el host único y Atrás, elección de valores tipados, host de selector personalizado y transporte de adjuntos simulado.
- Los exports iOS y Android de DarkMoneyApp pasaron la validación de rutas, las 32 fuentes y los 63 recursos por plataforma.
- DarkCompanyUI pasó TypeScript, 43 pruebas Vitest y 7 verificaciones de generación y fronteras. DarkFit pasó TypeScript, 245 pruebas y build de producción. Ambos starters se instalaron de forma independiente y generaron sus paquetes de producción.
- La prueba general en teléfono del 4 de diciembre corresponde a la entrega anterior. Para esta tanda queda por ejecutar la prueba física de Analítica → Acciones → Comprobantes → Volver, añadir y quitar adjuntos desde formularios, teclado en los selectores, expansión de Presupuestos y el protocolo de swipe en iOS tras cambiar de pestaña.
