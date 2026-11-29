# Resultado: base reutilizable de la familia Dark

Cierre de código: 2026-11-29. Plan e inventario iniciales del 2026-11-25.

## Implementado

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
no se unificaron. Los calendarios móviles que aplican la política de fechas de
DarkMoney siguen en la app; no se sustituyeron por el contrato de fechas limitado
de otro producto. Los controles sin uso demostrado tampoco se publican como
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
