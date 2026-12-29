# A1 · Línea base y matriz de migración

29-12-2026 · Windows, Node 26.12.1, npm 11.20.0. Móvil 9551a6e0, web b68a0a8, Shared 971eefa. Miniflare 5.20261217.1, workerd local, compatibilidad 2026-01-01, interfaz de bucle local, D1 efímera e identidad de prueba.

## Referencia reproducida

- npm ci en experiments/cloudflare y piloto original 4/4. PostgreSQL local de presupuesto correcto. Offline 66/66 en 17 grupos, catálogo y movimientos correctos, Jest 2.009/2.009 con tres procesos y --forceExit. Vendor, typecheck y git diff --check correctos.
- test:accounts, test:dashboard y test:parity fallan antes del cambio por resolución Node16 de paquetes ESM (TS1479, TS2835, TS2305). [smoke.mjs](../../experiments/cloudflare/smoke.mjs) usa los mismos 14 puntos de entrada con tsc bundler sin emitir y tsx. Pasaron los 14, incluida la referencia compartida. Lint inicial con 34 errores de import/first y 420 advertencias.
- [Carga determinista](../../experiments/cloudflare/workload.test.mjs) mediante cliente Supabase y lector reales, con fetch en memoria, cuentas USD/PEN, espacios personal y compartido, acceso externo vacío, campos opcionales, anulaciones y pago dividido. Comparación de tres lectores independientes con la misma proyección frente al lector compartido de 49842d84. Incluye completar el grupo. Bytes de respuesta JSON UTF-8 sin compresión, cabeceras ni TLS.

|Filas|Peticiones antes → después|Bytes antes → después|Ahorro|
|---|---|---|---|
|10|4 → 2|7.767 → 4.080|50 % de peticiones y 47,5 % de bytes|
|2.001|12 → 5|1.320.579 → 613.976|58,3 % y 53,5 %|

En una ejecución grande del lector compartido, sesión 0,003 ms, espera local 0,005 ms, solicitudes acumuladas 2,00 ms (consultas incluidas 1,28 ms), cero reintentos, proyección para pantalla 0,11 ms. Son fronteras simuladas y solapadas. Render nativo, persistencia de sesión, red y cola de producción requieren medición en B. Solo se emiten contadores y duraciones.

## Dependencias

Corte técnico de nombres y tipos del catálogo, sin registros de clientes. M y W indican literales en móvil y web, S en funciones locales, I acceso indirecto o pendiente de confirmar. Búsqueda de .from, .rpc e .invoke en TS/TSX de app, features, hooks, lib, providers, services, src y supabase/functions sin pruebas. Las llamadas dinámicas pueden quedar fuera. Ambos clientes gestionan sesión Supabase, refresco, enlaces y cierre. La app añade SQLite, IDs, cola y sincronización diferida. La web usa sus adaptadores y consultas directas. DarkMoneyShared calcula movimientos, tipos, agregados, fechas, patrimonio, proyección, duplicados y salud sin custodiar sesión. Mantener sus contratos de paridad y una sola autoridad de escritura por libro.

Con la app cerrada intervienen captura Android y tareas en segundo plano, recepción de correo, webhooks de pagos, envío push, digest, cron de tipos y generación de alertas. Distinguir captura local de confirmación en servidor y reconciliar por clave antes de volver a enviar. Comprobar en B las referencias sin objeto público homónimo (movement_analytics_signals, workspace_analytics_snapshots, claim_book_entries, find_darkmoney_users_by_ids) antes de retirar código. receipts es Storage.

## 50 tablas y 9 vistas públicas

L y E son lectura y escritura objetivo, sujetas a la política de cada operación. La matriz es una propuesta de transición. Las pruebas de servicios conservados son requisitos de integración en B. Espejo y lote se ensayan en A. Las 135 políticas listadas se conservan en PG o se sustituyen en el Worker cuando migra el recurso. Los 37 triggers se conservan en origen o se adaptan con su tabla.

|Origen|Cliente|Permiso y regla|Destino y prueba|Políticas|Trigger → función|
|---|---|---|---|---|---|
|accounts|MWS|L/E por espacio · saldo inicial, divisa y tarjeta | adaptar D1 · espejo|accounts_member_delete, accounts_member_insert, accounts_member_select, accounts_member_update|trg_accounts_updated_at → set_updated_at|
|activity_log|W|servicio o titular autorizado · ámbito y retención | conservar PG · privacidad|activity_log_member_insert, activity_log_member_select|—|
|ai_feature_daily_usage|S|titular/servicio · cuota y consentimiento | conservar PG · IA|—|—|
|ai_feature_snapshots|I|titular/servicio · cuota y consentimiento | conservar PG · IA|ai_feature_snapshots_select_own|—|
|ai_feature_usage_events|MS|titular/servicio · cuota y consentimiento | conservar PG · IA|—|—|
|ai_narrative_briefings|I|titular/servicio · cuota y consentimiento | conservar PG · IA|ai_narrative_briefings_select_own|—|
|ai_user_preferences|I|titular/servicio · cuota y consentimiento | conservar PG · IA|ai_user_preferences_insert_own, ai_user_preferences_select_own, ai_user_preferences_update_own|trg_ai_user_preferences_updated_at → set_updated_at_timestamp|
|app_error_logs|MS|servicio o titular autorizado · ámbito y retención | conservar PG · privacidad|app_error_logs_insert_any, app_error_logs_select_own|—|
|assistant_facts|S|titular/servicio · cuota y consentimiento | conservar PG · IA|assistant_facts_member_delete, assistant_facts_member_insert, assistant_facts_member_select|—|
|attachments|W|servicio o titular autorizado · ámbito y retención | conservar PG · privacidad|attachments_delete_workspace_members, attachments_insert_workspace_members, attachments_select_workspace_members|—|
|billing_events|S|L titular, E webhook · evento único | conservar PG · facturación|billing_events_service_role_only|—|
|budgets|MW|L/E por espacio · periodo, moneda y aviso | adaptar D1 · espejo|budgets_delete_workspace_members, budgets_insert_workspace_members, budgets_select_workspace_members, budgets_update_workspace_members|trg_budgets_updated_at → set_updated_at, trg_budgets_normalize_and_touch_updated_at → trg_budgets_normalize_and_touch_updated_at|
|categories|MWS|L/E por espacio · jerarquía y borrado sin perder movimientos | adaptar D1 · espejo|categories_member_delete, categories_member_insert, categories_member_select, categories_member_update|trg_categories_updated_at → set_updated_at|
|counterparties|MWS|L/E por espacio · restringir si debe | adaptar D1 · espejo|counterparties_member_delete, counterparties_member_insert, counterparties_member_select, counterparties_member_update|trg_counterparties_updated_at → set_updated_at|
|counterparty_roles|W|L/E por espacio · rol del contacto | adaptar D1 · espejo|counterparty_roles_member_delete, counterparty_roles_member_insert, counterparty_roles_member_select, counterparty_roles_member_update|trg_counterparty_roles_touch_updated_at → trg_counterparty_roles_touch_updated_at|
|currencies|I|L catálogo, E servicio · par y fecha | conservar PG · cambio|currencies_authenticated_select|—|
|dashboard_ai_cache|S|titular/servicio · cuota y consentimiento | conservar PG · IA|—|—|
|exchange_rates|MWS|L catálogo, E servicio · par y fecha | conservar PG · cambio|exchange_rates_delete_authenticated, exchange_rates_insert_authenticated, exchange_rates_manage_service_role, exchange_rates_select_authenticated, exchange_rates_update_authenticated|trg_exchange_rates_normalize → trg_exchange_rates_normalize|
|inbound_email_aliases|MS|L/E titular y tarea · evitar envío doble | conservar PG · detección|inbound_email_aliases_own_insert, inbound_email_aliases_own_select, inbound_email_aliases_own_update|—|
|movement_embeddings|S|titular/servicio · cuota y consentimiento | conservar PG · IA|movement_embeddings_member_select|—|
|movement_learning_feedback|MW|L/E titular y tarea · evitar envío doble | conservar PG · detección|movement_learning_feedback_insert_workspace_members, movement_learning_feedback_select_workspace_members|—|
|movement_templates|MW|L/E por espacio · referencias a cuentas | adaptar D1 · espejo|movement_templates_member_delete, movement_templates_member_insert, movement_templates_member_select, movement_templates_member_update|trg_movement_templates_updated_at → set_updated_at|
|movements|MWS|L/E por espacio · dos patas, estado y clave única | adaptar D1 · espejo|movements_member_delete, movements_member_insert, movements_member_select, movements_member_update|trg_movements_updated_at → set_updated_at, guard_detected_split_commit → guard_detected_split_commit, reconcile_after_manual_movement → reconcile_after_manual_movement, trg_movements_sync_subscription → tg_movements_sync_subscription, guard_email_detected_movement_pro → guard_email_detected_movement, resolve_detection_after_movement_insert → resolve_detection_after_movement_insert|
|notification_detected_movement_suggestions|MWS|L/E titular y tarea · evitar envío doble | conservar PG · detección|detected_movement_suggestions_workspace_members_insert, detected_movement_suggestions_workspace_members_select, detected_movement_suggestions_workspace_members_update|guard_email_detection_suggestion_pro → guard_email_detection_suggestion|
|notification_detection_app_settings|MW|L/E titular y tarea · evitar envío doble | conservar PG · detección|notification_detection_app_settings_owner_insert, notification_detection_app_settings_owner_select, notification_detection_app_settings_owner_update|—|
|notification_detection_telemetry|M|L/E titular y tarea · evitar envío doble | conservar PG · detección|notification_detection_telemetry_workspace_members_insert, notification_detection_telemetry_workspace_members_select|—|
|notification_digest_daily_log|S|L/E titular y tarea · evitar envío doble | conservar PG · detección|—|—|
|notification_preferences|MWS|L/E titular y tarea · evitar envío doble | conservar PG · detección|notification_preferences_own_delete, notification_preferences_own_insert, notification_preferences_own_select, notification_preferences_own_update|trg_notification_preferences_updated_at → set_updated_at|
|notification_push_delivery_log|S|L/E titular y tarea · evitar envío doble | conservar PG · detección|—|—|
|notification_suggestion_actions|M|L/E titular y tarea · evitar envío doble | conservar PG · detección|notification_suggestion_actions_workspace_members_insert, notification_suggestion_actions_workspace_members_select|—|
|notifications|MWS|L/E titular y tarea · evitar envío doble | conservar PG · detección|notifications_own_delete, notifications_own_insert, notifications_own_select, notifications_own_update|notify_push_on_insert → http_request, trg_notifications_updated_at → set_updated_at|
|obligation_change_history|W|titular/admin o invitación acotada · revocar | conservar PG · acceso|obligation_change_history_member_delete, obligation_change_history_member_insert, obligation_change_history_member_select, obligation_change_history_member_update|—|
|obligation_event_viewer_links|MW|titular/admin o invitación acotada · revocar | conservar PG · acceso|viewer_manage_own_links|—|
|obligation_events|MWS|alta agrupada por padre · pago positivo sin exceso | adaptar D1 · espejo|obligation_events_member_delete, obligation_events_member_insert, obligation_events_member_select, obligation_events_member_update|trg_notify_viewer_on_payment → notify_viewer_on_obligation_payment, trg_obligation_events_updated_at → set_updated_at, obligation_events_settle_and_guard → obligation_events_settle_and_guard|
|obligation_payment_requests|MWS|titular/admin o invitación acotada · revocar | conservar PG · acceso|owner_can_update_request, read_own_requests, viewer_can_insert_request|—|
|obligation_shares|MWS|titular/admin o invitación acotada · revocar | conservar PG · acceso|obligation_shares_select_workspace_members, obligation_shares_service_role_all|trg_obligation_shares_normalize_and_touch_updated_at → trg_obligation_shares_normalize_and_touch_updated_at|
|obligations|MWS|L/E por espacio · principal y pendiente | adaptar D1 · espejo|obligations_member_delete, obligations_member_insert, obligations_member_select, obligations_member_update|trg_obligations_updated_at → set_updated_at|
|profiles|MWS|titular/admin o invitación acotada · revocar | conservar PG · acceso|profiles_insert, profiles_select, profiles_update|trg_profiles_updated_at → set_updated_at, trg_profiles_bootstrap_workspace → bootstrap_personal_workspace|
|recurring_income|MWS|L/E por espacio · frecuencia y siguiente fecha | adaptar D1 · espejo|recurring_income_delete_workspace_members, recurring_income_insert_workspace_members, recurring_income_select_workspace_members, recurring_income_update_workspace_members|trg_recurring_income_normalize_and_touch → trg_recurring_income_normalize_and_touch|
|recurring_income_occurrences|MW|L/E por espacio · llegada y siguiente fecha juntas | adaptar D1 · espejo|workspace_members_delete_recurring_income_occurrences, workspace_members_insert_recurring_income_occurrences, workspace_members_select_recurring_income_occurrences, workspace_members_update_recurring_income_occurrences|trg_recurring_income_occurrences_updated_at → set_updated_at|
|spend_types|MWS|L/E por espacio · exclusión de gasto típico | adaptar D1 · espejo|spend_types_member_delete, spend_types_member_insert, spend_types_member_select, spend_types_member_update|trg_spend_types_updated_at → set_updated_at|
|subscription_occurrences|MW|L por padre · padre y fecha únicos | adaptar D1 · espejo|subscription_occurrences_member_delete, subscription_occurrences_member_insert, subscription_occurrences_member_select, subscription_occurrences_member_update|trg_subscription_occurrences_updated_at → set_updated_at|
|subscriptions|MWS|L/E por espacio · vencimiento y partes | adaptar D1 · espejo|subscriptions_member_delete, subscriptions_member_insert, subscriptions_member_select, subscriptions_member_update|trg_subscriptions_updated_at → set_updated_at, trg_subscriptions_sync_occurrences → tg_subscriptions_sync_occurrences|
|sync_applied_ops|I|solo servicio · reserva y replay | sustituir en D1 · lote|sync_applied_ops_own_insert, sync_applied_ops_own_select|—|
|sync_tables|I|solo servicio · reserva y replay | sustituir en D1 · lote|sync_tables_select|—|
|user_entitlements|MWS|L titular, E webhook · evento único | conservar PG · facturación|user_entitlements_manage_service_role, user_entitlements_select_self|trg_user_entitlements_touch_updated_at → trg_user_entitlements_touch_updated_at|
|v_account_balances|MWS|L autorizada en origen · sin filas ajenas | conservar PG · paridad|—|—|
|v_budget_progress|MWS|L autorizada en origen · sin filas ajenas | conservar PG · paridad|—|—|
|v_counterparty_summary|MW|L autorizada en origen · sin filas ajenas | conservar PG · paridad|—|—|
|v_latest_exchange_rates|MS|L autorizada en origen · sin filas ajenas | conservar PG · paridad|—|—|
|v_obligation_summary|MS|L autorizada en origen · sin filas ajenas | conservar PG · paridad|—|—|
|v_subscription_payment_receipts|I|L autorizada en origen · sin filas ajenas | conservar PG · paridad|—|—|
|v_subscription_upcoming|S|L autorizada en origen · sin filas ajenas | conservar PG · paridad|—|—|
|v_user_workspaces|S|L autorizada en origen · sin filas ajenas | conservar PG · paridad|—|—|
|v_workspace_balances|I|L autorizada en origen · sin filas ajenas | conservar PG · paridad|—|—|
|workspace_financial_goals|W|L/E por espacio · objetivo del titular | adaptar D1 · espejo|workspace_financial_goals_delete_own, workspace_financial_goals_insert_own, workspace_financial_goals_select_own, workspace_financial_goals_update_own|trg_workspace_financial_goals_touch_updated_at → trg_workspace_financial_goals_touch_updated_at|
|workspace_invitations|WS|titular/admin o invitación acotada · revocar | conservar PG · acceso|workspace_invitations_insert_workspace_managers, workspace_invitations_select_related_users, workspace_invitations_update_workspace_managers_or_invited|trg_workspace_invitations_updated_at → set_updated_at|
|workspace_members|MWS|titular/admin o invitación acotada · revocar | conservar PG · acceso|workspace_members_delete, workspace_members_insert, workspace_members_select, workspace_members_update|trg_workspace_members_updated_at → set_updated_at|
|workspaces|MWS|titular/admin o invitación acotada · revocar | conservar PG · acceso|workspaces_member_select, workspaces_member_update, workspaces_owner_delete, workspaces_owner_insert|trg_workspaces_updated_at → set_updated_at|

## 44 funciones SQL propias

|Función|Cliente|Decisión y verificación|
|---|---|---|
|bootstrap_personal_workspace|I|conservar · permisos y regresión PG|
|detected_registration_has_other_links|I|conservar · permisos y regresión PG|
|detection_reconciliation_matches|I|conservar · permisos y regresión PG|
|detection_reconciliation_text|I|conservar · permisos y regresión PG|
|find_darkmoney_user_by_email|S|conservar · permisos y regresión PG|
|guard_detected_split_commit|I|conservar · permisos y regresión PG|
|guard_email_detected_movement|I|conservar · permisos y regresión PG|
|guard_email_detection_suggestion|I|conservar · permisos y regresión PG|
|has_email_detection_pro_access|MWS|conservar · permisos y regresión PG|
|is_workspace_member|I|conservar · permisos y regresión PG|
|list_shared_obligations|MW|conservar · permisos y regresión PG|
|match_movements|S|conservar · permisos y regresión PG|
|movement_filter_amount|I|adaptar · conservar hasta paridad de efectos y totales|
|movements_filtered_summary|M|adaptar · conservar hasta paridad de efectos y totales|
|next_subscription_due|I|adaptar · conservar hasta paridad de efectos y totales|
|notify_viewer_on_obligation_payment|I|conservar · permisos y regresión PG|
|obligation_events_settle_and_guard|I|adaptar · conservar hasta paridad de efectos y totales|
|obligation_pending_amount|I|adaptar · conservar hasta paridad de efectos y totales|
|pull_changes|I|sustituir · contrato y aislamiento|
|pull_subscription_occurrences|I|sustituir · contrato y aislamiento|
|push_batch|I|sustituir · contrato y aislamiento|
|reconcile_after_manual_movement|I|conservar · permisos y regresión PG|
|reconcile_detected_movements|MW|conservar · permisos y regresión PG|
|register_detected_movement_split|MW|conservar · permisos y regresión PG|
|reserve_ids|I|sustituir · contrato y aislamiento|
|resolve_detection_after_movement_insert|I|conservar · permisos y regresión PG|
|set_updated_at|I|adaptar · conservar hasta paridad de efectos y totales|
|set_updated_at_timestamp|I|adaptar · conservar hasta paridad de efectos y totales|
|shares_workspace_with|I|conservar · permisos y regresión PG|
|sync_apply_op|I|sustituir · contrato y aislamiento|
|sync_has_column|I|sustituir · contrato y aislamiento|
|sync_live_ids|I|sustituir · contrato y aislamiento|
|sync_purge_applied_ops|I|sustituir · contrato y aislamiento|
|sync_subscription_occurrences|I|adaptar · conservar hasta paridad de efectos y totales|
|tg_movements_sync_subscription|I|adaptar · conservar hasta paridad de efectos y totales|
|tg_subscriptions_sync_occurrences|I|adaptar · conservar hasta paridad de efectos y totales|
|trg_budgets_normalize_and_touch_updated_at|I|adaptar · conservar hasta paridad de efectos y totales|
|trg_counterparty_roles_touch_updated_at|I|adaptar · conservar hasta paridad de efectos y totales|
|trg_exchange_rates_normalize|I|adaptar · conservar hasta paridad de efectos y totales|
|trg_obligation_shares_normalize_and_touch_updated_at|I|adaptar · conservar hasta paridad de efectos y totales|
|trg_recurring_income_normalize_and_touch|I|adaptar · conservar hasta paridad de efectos y totales|
|trg_user_entitlements_touch_updated_at|I|adaptar · conservar hasta paridad de efectos y totales|
|trg_workspace_financial_goals_touch_updated_at|I|adaptar · conservar hasta paridad de efectos y totales|
|undo_detected_movement_registration|MW|conservar · permisos y regresión PG|

## 46 Edge Functions

Conservar todas en Supabase durante A y validar antes de cambiar su fuente de lectura. Restringir credencial de servicio a la acción, autenticar callbacks del proveedor y limitar el contenido de avisos.

|Función|Cliente|Prueba de integración B|
|---|---|---|
|accept-obligation-share|I|identidad, expiración y revocación|
|accept-workspace-invitation|M|identidad, expiración y revocación|
|accept-workspace-invite|I|identidad, expiración y revocación|
|assistant-chat|I|cuota, minimización y ámbito|
|cancel-paddle-subscription|I|firma, replay y plan|
|categorize-inbox-ai|I|cuota, minimización y ámbito|
|create-obligation-share-invite|I|identidad, expiración y revocación|
|create-paddle-customer-portal|I|firma, replay y plan|
|create-shared-workspace|I|identidad, expiración y revocación|
|create-workspace-invitation|I|identidad, expiración y revocación|
|daily-ai-digest|I|cuota, minimización y ámbito|
|dashboard-advanced-ai-flow|I|cuota, minimización y ámbito|
|dashboard-advanced-ai-health|I|cuota, minimización y ámbito|
|dashboard-advanced-ai-history|I|cuota, minimización y ámbito|
|dashboard-advanced-ai-patterns|I|cuota, minimización y ámbito|
|dashboard-advanced-ai-summary|I|cuota, minimización y ámbito|
|decline-obligation-share|I|identidad, expiración y revocación|
|decline-workspace-invite|I|identidad, expiración y revocación|
|delete-account|I|identidad, expiración y revocación|
|generate-financial-briefing|I|cuota, minimización y ámbito|
|get-obligation-share-invite|I|identidad, expiración y revocación|
|get-workspace-collaboration|I|identidad, expiración y revocación|
|get-workspace-invite|I|identidad, expiración y revocación|
|inbound-email-detection|I|cuota, minimización y ámbito|
|invite-banner|I|identidad, expiración y revocación|
|list-billing-history|I|firma, replay y plan|
|list-shared-obligations|W|identidad, expiración y revocación|
|mercado-pago-webhook|I|firma, replay y plan|
|movement-budget-ai-recommendation|I|cuota, minimización y ámbito|
|movement-category-ai-suggestion|I|cuota, minimización y ámbito|
|movement-counterparty-ai-suggestion|I|cuota, minimización y ámbito|
|movement-description-ai-cleanup|I|cuota, minimización y ámbito|
|movement-duplicate-ai-check|MW|cuota, minimización y ámbito|
|movement-recurring-ai-suggestion|I|cuota, minimización y ámbito|
|movement-risk-ai-explanation|I|cuota, minimización y ámbito|
|notification-movement-ai-classifier|I|cuota, minimización y ámbito|
|notify-obligation-viewers|I|identidad, expiración y revocación|
|obligation-share-invite-details|I|identidad, expiración y revocación|
|paddle-webhook|I|firma, replay y plan|
|proactive-insights|I|cuota, minimización y ámbito|
|reactivate-paddle-subscription|I|firma, replay y plan|
|send-daily-notification-digest|I|cuota, minimización y ámbito|
|send-push-notifications|I|idempotencia y destino autorizado|
|sync-exchange-rates|I|idempotencia y destino autorizado|
|unlink-obligation-share|I|identidad, expiración y revocación|
|workspace-invite-details|M|identidad, expiración y revocación|

## Cinco tareas y dos depósitos

Conservar en PostgreSQL y comprobar una ejecución por ventana. Nombres reconstruidos de migraciones y auditorías sin copiar comandos privados. daily-notification-digest-lima-9pm envía por fecha local, proactive-insights-weekly y proactive-insights-anomaly separan análisis semanal y anomalías, app-error-logs-retention depura por antigüedad y sync-exchange-rates actualiza pares por fecha. El digest duplicado send-daily-notification-digest se retiró según 202609130002. Verificar horarios efectivos en B.

Conservar Storage y probar descarga, revocación, baja del titular y caducidad. avatars permite lectura pública según nomenclatura, revisar visibilidad y cachés antes de migrar. receipts exige validar espacio y objeto. Las diez políticas de Storage son independientes de las 135 públicas.

- Avatars publicos de lectura
- Usuario pro puede subir su avatar
- Usuario puede actualizar su propio avatar
- Usuario puede eliminar su propio avatar
- receipts_delete_workspace_members 1lnm9mj_0
- receipts_delete_workspace_members 1lnm9mj_1
- receipts_insert_workspace_members 1lnm9mj_0
- receipts_select_workspace_members 1lnm9mj_0
- receipts_update_workspace_members 1lnm9mj_0
- receipts_update_workspace_members 1lnm9mj_1
