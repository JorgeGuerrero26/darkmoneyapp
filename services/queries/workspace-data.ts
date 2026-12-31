import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { optionalAnalytics } from "./optional-analytics";
import { parseScheduledChanges } from "../../features/recurring-income/lib/scheduledChanges";
import { useCallback, useMemo } from "react";
import { InteractionManager, Platform } from "react-native";
import type { WorkspaceInvitationStatus } from "../../types/domain";

import { UNIVERSAL_LINK_HOST } from "../../constants/config";
import { supabase, supabaseAnonKey, supabaseUrl } from "../../lib/supabase";
import { accountReader, selectLabAccounts } from "./lab-accounts";
import { SAVE_CEILING_MS } from "../../lib/fetch-timeout-budget";
import { withTimeout } from "../../lib/promise-utils";
import { STALE, queryClient, recoverSession } from "../../lib/query-client";
import { dropMovementFromPages } from "./drop-movement-from-pages";
import { createCatalogHistoryReader, fetchCatalogMovementRows, type CatalogColumn } from "./catalog-history";
import { catalogMovementAmount } from "../../lib/catalog-money";
import { movementActsAsIncome } from "../../lib/movement-amounts";
import { isCoreSnapshot, patchSnapshotWithCreatedMovement } from "./snapshot-cache";
import {
  resolveAiEdgeTimeoutMs,
} from "../../lib/ai-request-utils";
import { logWarn } from "../../lib/error-logger";
import { retryOnceIfSessionStale } from "../../lib/session-retry";
import { dateStrToISO, filterDateFrom, filterDateTo } from "../../lib/date";
import { displayCategoryName } from "../../lib/category-display-name";
import { notificationDetection } from "../../lib/notification-detection-native";
import { scheduleCoalescedTask } from "../../lib/query-refresh-coalescer";
import { offlineRuntime } from "../../lib/offline/instance";
import { whenSent } from "../../lib/offline/ensure-sent";
import { withLocalBalanceRows } from "../../lib/offline/local-balances";
import { withLocalRows } from "../../lib/offline/local-rows";
import { withLocalBudgetRows } from "./offline-budgets";
import { withLocalObligations } from "./offline-obligations";
import { withLocalCounterpartyMovements } from "./offline-counterparties";
import { useOfflineLocalReady, useOfflineFlag } from "../../lib/offline/react";
import { toDashboardMovementRow, type LocalDashboardRange } from "../../features/dashboard/lib/localDashboardMovements";
import {
  mirrorObligationEventAttachmentsToMovement,
  type AttachmentLike,
} from "../../lib/entity-attachments";
import { sortObligationEventsNewestFirst } from "../../lib/sort-obligation-events";
import { fetchLiveExchangeRate, type LiveExchangeRate } from "../../lib/exchange-rate-providers";
import { useUiStore } from "../../store/ui-store";
import {
  convertAmountToWorkspaceBase,
  computeNextRecurringDate,
  subscriptionFrequencyListLabel,
} from "../../lib/subscription-helpers";
import { buildIncomeArrival } from "../../features/recurring-income/lib/buildIncomeArrival";
import type { AppProfile } from "../../lib/auth-context";
import type {
  AccountSummary,
  BudgetOverview,
  CategoryOverview,
  CategorySummary,
  CounterpartyOverview,
  CounterpartyPostedMovement,
  CounterpartyRoleType,
  CounterpartySummary,
  ExchangeRateSummary,
  JsonValue,
  MovementRecord,
  MovementAnalyticsSignal,
  MovementLearningFeedback,
  MovementType,
  MovementStatus,
  ObligationDirection,
  ObligationOriginType,
  ObligationStatus,
  ObligationSummary,
  ObligationEventSummary,
  ObligationShareSummary,
  SharedObligationSummary,
  PendingObligationShareInviteItem,
  ObligationPaymentRequest,
  ObligationEventViewerLink,
  UserEntitlementSummary,
  WorkspaceAnalyticsSnapshot,
  RecurringIncomeFrequency,
  RecurringIncomeStatus,
  RecurringIncomeOccurrenceSummary,
  SubscriptionFrequency,
  CategoryPostedMovement,
  RecurringIncomeSummary,
  SubscriptionPostedMovement,
  SubscriptionSummary,
  Workspace,
  WorkspaceKind,
  WorkspaceRole,
} from "../../types/domain";

import {
  attachMovementToObligationEvent,
  fetchNextObligationInstallmentNo,
  fetchObligationEventsByObligationId,
  fetchObligationWorkspaceId,
  insertObligationPaymentEventWithFallback,
  mapObligation,
  mapObligationEventRowsToSummaries,
  movementTypeForObligationEvent,
  readMovementMetadataEventId,
  resolveMovementAccountId,
  resolveOwnerDeleteRequestNotification,
  resolveOwnerEditRequestNotification,
  resolveOwnerMovementIdForObligationEvent,
  resolveViewerDeletePendingNotification,
  resolveViewerEditPendingNotification,
  syncViewerLinkedMovementsForEvent,
  updateObligationEventAndSyncMovements,
  type UpdateObligationEventInput,
} from "./obligations-impl";

type NumericLike = number | string | null;

export function toNum(val: NumericLike): number {
  if (val === null || val === undefined) return 0;
  const n = Number(val);
  return isNaN(n) ? 0 : n;
}

function joinNotes(...parts: Array<string | null | undefined>) {
  const normalized = parts
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part));
  return normalized.length > 0 ? normalized.join("\n") : null;
}

function formatAmountWithCurrency(amount: number, currencyCode: string) {
  return `${currencyCode.trim().toUpperCase()} ${amount.toLocaleString("es-PE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatSupabaseError(error: {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
}) {
  return [error.code, error.message, error.details, error.hint]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(" | ");
}

export function isDuplicateConstraintMessage(message: string | null | undefined): boolean {
  const normalized = message?.toLowerCase() ?? "";
  return (
    normalized.includes("23505") ||
    normalized.includes("unique") ||
    normalized.includes("duplicate") ||
    normalized.includes("duplicado") ||
    normalized.includes("already exists") ||
    normalized.includes("ya existe") ||
    normalized.includes("ya existen") ||
    normalized.includes("registro existente")
  );
}

function isMissingRelationError(
  error: { message?: string | null; details?: string | null; hint?: string | null } | null | undefined,
  relationName: string,
): boolean {
  const joined = [error?.message, error?.details, error?.hint].filter(Boolean).join(" ").toLowerCase();
  const relation = relationName.trim().toLowerCase();
  return (
    joined.includes(relation) &&
    (
      joined.includes("does not exist") ||
      joined.includes("could not find") ||
      joined.includes("schema cache") ||
      joined.includes("no existe")
    )
  );
}

function buildHostedAppUrl(): string | null {
  const host = UNIVERSAL_LINK_HOST.trim();
  if (!host) return null;
  if (/^https?:\/\//i.test(host)) return host.replace(/\/+$/, "");
  return `https://${host.replace(/^\/+/, "").replace(/\/+$/, "")}`;
}

// Lista de emails con acceso Pro de fallback (cuando el cliente no puede llegar
// a Supabase o el entitlement aun no esta seteado). Configurable via env var
// EXPO_PUBLIC_FALLBACK_PRO_EMAILS como CSV sin rebuild.
function parseFallbackProEmails(): Set<string> {
  const raw = process.env.EXPO_PUBLIC_FALLBACK_PRO_EMAILS;
  const source = raw && raw.trim().length > 0 ? raw : "joradrianmori@gmail.com";
  const set = new Set<string>();
  for (const part of source.split(",")) {
    const normalized = part.trim().toLowerCase();
    if (normalized) set.add(normalized);
  }
  return set;
}

const FALLBACK_PRO_EMAILS = parseFallbackProEmails();

function hasFallbackProAccess(email?: string | null): boolean {
  return Boolean(email && FALLBACK_PRO_EMAILS.has(email.trim().toLowerCase()));
}

type BackgroundRefreshNotice = {
  message: string;
  description?: string;
};

const DEFAULT_BACKGROUND_REFRESH_NOTICE: BackgroundRefreshNotice = {
  message: "Actualizando datos",
  description: "Puedes seguir usando la app mientras sincronizamos balances y listados.",
};

export function runBackgroundQueryRefresh(
  queryClient: QueryClient,
  queryKeys: Array<readonly unknown[]>,
  notice: BackgroundRefreshNotice = DEFAULT_BACKGROUND_REFRESH_NOTICE,
) {
  let noticeId: string | null = null;
  const showTimer = setTimeout(() => {
    noticeId = useUiStore.getState().showActivityNotice(notice.message, notice.description);
  }, 220);

  InteractionManager.runAfterInteractions(() => {
    void Promise.all(queryKeys.map((queryKey) => queryClient.invalidateQueries({ queryKey })))
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(showTimer);
        if (noticeId) {
          useUiStore.getState().dismissActivityNotice(noticeId);
        }
      });
  });
}

function buildFallbackEntitlement(
  userId: string | null | undefined,
  email?: string | null,
): UserEntitlementSummary {
  const proAccessEnabled = hasFallbackProAccess(email);
  return {
    userId: userId ?? "",
    planCode: proAccessEnabled ? "pro" : "free",
    proAccessEnabled,
    billingStatus: null,
    billingProvider: null,
    providerCustomerId: null,
    providerSubscriptionId: null,
    currentPeriodStart: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    manualOverride: proAccessEnabled,
  };
}

function edgeFunctionFallbackMessage(name: string, response?: Response): string {
  const status = response?.status ?? null;
  if (status === 404) return `La función ${name} no está disponible.`;
  if (status === 401) return "Tu sesión expiró. Vuelve a iniciar sesión.";
  if (status === 403) return `La función ${name} devolvió 403. Puede ser permisos o plan Pro.`;
  if (status != null) return `La función ${name} devolvió error (${status}).`;
  return `No se pudo completar la función ${name}.`;
}

function logEdgeFunctionDebug(name: string, meta: Record<string, unknown>) {
  const stage = typeof meta.stage === "string" ? meta.stage : "";
  const responseStatus = typeof meta.responseStatus === "number" ? meta.responseStatus : null;
  const isFailureStage =
    stage.includes("error") ||
    stage.includes("mismatch") ||
    stage.includes("missing-token") ||
    stage.includes("invalid") ||
    stage.includes("failed");
  const shouldWarn = isFailureStage || (responseStatus != null && responseStatus >= 400);
  if (!shouldWarn) return;
  if (__DEV__) console.warn(`[EdgeFunction:${name}]`, meta);
}

function decodeJwtPayload(token: string | null | undefined): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4 || 4)) % 4);
    const decoded = globalThis.atob ? globalThis.atob(padded) : null;
    if (!decoded) return null;
    return JSON.parse(decoded) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractSupabaseProjectRef(rawUrl: string | null | undefined): string | null {
  if (!rawUrl?.trim()) return null;
  try {
    const hostname = new URL(rawUrl).hostname.trim().toLowerCase();
    const projectRef = hostname.split(".")[0]?.trim();
    return projectRef || null;
  } catch {
    const match = rawUrl.match(/^https?:\/\/([^.]+)\./i);
    return match?.[1]?.trim().toLowerCase() || null;
  }
}

function extractJwtProjectRef(payload: Record<string, unknown> | null): string | null {
  if (!payload) return null;
  const directRef =
    typeof payload.ref === "string" && payload.ref.trim()
      ? payload.ref.trim().toLowerCase()
      : null;
  if (directRef) return directRef;

  const issuer = typeof payload.iss === "string" ? payload.iss.trim() : "";
  if (!issuer) return null;
  return extractSupabaseProjectRef(issuer);
}

async function clearLocalSessionSilently() {
  if (!supabase) return;
  try {
    await supabase.auth.signOut({ scope: "local" });
  } catch {
    try {
      await supabase.auth.signOut();
    } catch {
      // Ignore cleanup failures.
    }
  }
}

async function readEdgeFunctionErrorMessage(
  name: string,
  error: unknown,
  response?: Response,
): Promise<string> {
  const targetResponse =
    response ??
    (typeof error === "object" &&
    error !== null &&
    "context" in error &&
    (error as { context?: unknown }).context instanceof Response
      ? (error as { context: Response }).context
      : undefined);

  if (targetResponse) {
    try {
      const contentType = targetResponse.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("application/json")) {
        const payload = (await targetResponse.clone().json()) as Record<string, unknown>;
        const jsonMessage = [
          typeof payload.error === "string" ? payload.error : null,
          typeof payload.message === "string" ? payload.message : null,
          typeof payload.details === "string" ? payload.details : null,
          typeof payload.hint === "string" ? payload.hint : null,
        ].find((value): value is string => Boolean(value?.trim()));
        if (jsonMessage) return jsonMessage;
      }

      const text = (await targetResponse.clone().text()).trim();
      if (text) return text;
    } catch {
      // Ignore parse failures and fallback below.
    }
  }

  if (error instanceof Error && error.message?.trim()) {
    return error.message;
  }

  return edgeFunctionFallbackMessage(name, targetResponse);
}

function isEdgeFunctionAuthSessionError(message: string) {
  const normalized = message.trim().toLowerCase();
  if (!normalized) return false;
  return normalized.includes("auth session missing") ||
    normalized.includes("session missing") ||
    normalized.includes("invalid jwt") ||
    normalized.includes("jwt expired");
}

// ─── Row types ────────────────────────────────────────────────────────────────

type WorkspaceMemberRow = {
  workspace_id: number;
  role: WorkspaceRole;
  is_default_workspace: boolean;
  joined_at: string;
};

type WorkspaceRow = {
  id: number;
  owner_user_id: string;
  name: string;
  kind: WorkspaceKind;
  base_currency_code: string | null;
  description: string | null;
  is_archived: boolean;
};

type AccountBalanceRow = {
  account_id: number;
  workspace_id: number;
  current_balance: NumericLike;
};

type BudgetProgressRow = {
  id: number;
  workspace_id: number;
  created_by_user_id: string | null;
  updated_by_user_id: string | null;
  name: string;
  period_start: string;
  period_end: string;
  currency_code: string;
  category_id: number | null;
  category_name: string | null;
  account_id: number | null;
  account_name: string | null;
  spend_type_id?: number | null;
  spend_type_name?: string | null;
  scope_kind: BudgetOverview["scopeKind"];
  scope_label: string;
  limit_amount: NumericLike;
  spent_amount: NumericLike;
  remaining_amount: NumericLike;
  used_percent: NumericLike;
  alert_percent: NumericLike;
  movement_count: number | null;
  rollover_enabled: boolean;
  recurrence?: string | null;
  notes: string | null;
  is_active: boolean;
  is_near_limit: boolean;
  is_over_limit: boolean;
  is_pinned?: boolean | null;
  created_at: string;
  updated_at: string;
};

export type ObligationSummaryRow = {
  id: number;
  workspace_id: number;
  direction: ObligationSummary["direction"];
  origin_type: ObligationOriginType;
  status: ObligationStatus;
  title: string;
  counterparty_id: number | null;
  settlement_account_id: number | null;
  currency_code: string;
  principal_initial_amount: NumericLike;
  principal_increase_total: NumericLike;
  principal_decrease_total: NumericLike;
  principal_current_amount: NumericLike;
  interest_total: NumericLike;
  fee_total: NumericLike;
  adjustment_total: NumericLike;
  discount_total: NumericLike;
  writeoff_total: NumericLike;
  payment_total: NumericLike;
  pending_amount: NumericLike;
  progress_percent: NumericLike;
  start_date: string;
  due_date: string | null;
  installment_amount: NumericLike;
  installment_count: number | null;
  /** Plan de pagos serializado. Ver `features/obligations/lib/payment-plan.ts`. */
  payment_plan?: unknown;
  interest_rate: NumericLike;
  description: string | null;
  notes: string | null;
  payment_count: number;
  last_payment_date: string | null;
  last_event_date: string | null;
  created_at: string;
  updated_at: string;
};

export type ObligationEventRow = {
  id: number;
  obligation_id: number;
  event_type: ObligationEventSummary["eventType"];
  event_date: string;
  created_at?: string | null;
  amount: NumericLike;
  installment_no: number | null;
  reason: string | null;
  description: string | null;
  notes: string | null;
  movement_id: number | null;
  created_by_user_id: string | null;
  metadata: JsonValue | null;
};

type SubscriptionRow = {
  id: number;
  workspace_id: number;
  name: string;
  vendor_party_id: number | null;
  account_id: number | null;
  category_id: number | null;
  currency_code: string;
  amount: NumericLike;
  frequency: SubscriptionFrequency;
  interval_count: number;
  day_of_month: number | null;
  day_of_week: number | null;
  start_date: string;
  next_due_date: string;
  end_date: string | null;
  status: SubscriptionSummary["status"];
  remind_days_before: number;
  auto_create_movement: boolean;
  description: string | null;
  notes: string | null;
  is_pinned?: boolean | null;
};

type RecurringIncomeRow = {
  id: number;
  workspace_id: number;
  name: string;
  payer_party_id: number | null;
  account_id: number | null;
  category_id: number | null;
  currency_code: string;
  amount: NumericLike;
  /** Bruto en planilla, opcional. Informativo: manda `amount`, que es lo que LLEGA. */
  gross_amount?: NumericLike | null;
  /** Descuentos copiados de la boleta: `[{name, amount}]`. */
  deductions?: { name: string; amount: number }[] | null;
  scheduled_changes?: { effective_date: string; amount: number }[] | null;
  frequency: RecurringIncomeFrequency;
  interval_count: number;
  day_of_month: number | null;
  day_of_week: number | null;
  start_date: string;
  next_expected_date: string;
  end_date: string | null;
  status: RecurringIncomeStatus;
  remind_days_before: number;
  description: string | null;
  notes: string | null;
  is_pinned?: boolean | null;
};

type ExchangeRateRow = {
  from_currency_code: string;
  to_currency_code: string;
  rate: NumericLike;
  effective_at: string;
};

// ─── Mappers ──────────────────────────────────────────────────────────────────

function mapWorkspace(row: WorkspaceRow, memberRow: WorkspaceMemberRow): Workspace {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    role: memberRow.role,
    description: row.description ?? "",
    baseCurrencyCode: row.base_currency_code ?? "PEN",
    isDefaultWorkspace: memberRow.is_default_workspace,
    isArchived: row.is_archived,
    joinedAt: memberRow.joined_at,
    ownerUserId: row.owner_user_id,
  };
}

export function mapBudget(row: BudgetProgressRow): BudgetOverview {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    createdByUserId: row.created_by_user_id,
    updatedByUserId: row.updated_by_user_id,
    name: row.name,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    currencyCode: row.currency_code,
    categoryId: row.category_id,
    categoryName: row.category_name == null ? null : displayCategoryName(row.category_name),
    accountId: row.account_id,
    accountName: row.account_name,
    spendTypeId: row.spend_type_id ?? null,
    spendTypeName: row.spend_type_name ?? null,
    scopeKind: row.scope_kind,
    scopeLabel: row.scope_label,
    limitAmount: toNum(row.limit_amount),
    spentAmount: toNum(row.spent_amount),
    remainingAmount: toNum(row.remaining_amount),
    usedPercent: toNum(row.used_percent),
    alertPercent: toNum(row.alert_percent),
    movementCount: row.movement_count ?? 0,
    rolloverEnabled: row.rollover_enabled,
    recurrence: (row.recurrence ?? "none") as BudgetOverview["recurrence"],
    notes: row.notes,
    isActive: row.is_active,
    isNearLimit: row.is_near_limit,
    isOverLimit: row.is_over_limit,
    isPinned: row.is_pinned ?? false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapSubscription(
  row: SubscriptionRow,
  categoryMap: Map<number, string>,
  counterpartyMap: Map<number, string>,
  accountMap: Map<number, string>,
  frequencyLabels: Record<SubscriptionFrequency, string>,
  baseCurrency: string,
  exchangeRates: ExchangeRateSummary[],
): SubscriptionSummary {
  const amount = toNum(row.amount);
  const amountInBaseCurrency = convertAmountToWorkspaceBase(
    amount,
    row.currency_code,
    baseCurrency,
    exchangeRates,
  );
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    vendorPartyId: row.vendor_party_id,
    vendor: row.vendor_party_id ? (counterpartyMap.get(row.vendor_party_id) ?? "") : "",
    accountId: row.account_id,
    categoryId: row.category_id,
    categoryName: row.category_id ? (categoryMap.get(row.category_id) ?? null) : null,
    status: row.status,
    amount,
    amountInBaseCurrency,
    currencyCode: row.currency_code,
    frequency: row.frequency,
    frequencyLabel: subscriptionFrequencyListLabel(row.interval_count, row.frequency, frequencyLabels),
    intervalCount: row.interval_count,
    dayOfMonth: row.day_of_month,
    dayOfWeek: row.day_of_week,
    startDate: row.start_date,
    nextDueDate: row.next_due_date,
    endDate: row.end_date,
    remindDaysBefore: row.remind_days_before,
    accountName: row.account_id ? (accountMap.get(row.account_id) ?? null) : null,
    autoCreateMovement: row.auto_create_movement,
    description: row.description,
    notes: row.notes,
    isPinned: row.is_pinned ?? false,
  };
}

type CounterpartyDbRow = {
  id: number;
  workspace_id: number;
  name: string;
  type: CounterpartySummary["type"];
  is_archived: boolean;
  is_pinned?: boolean | null;
  phone: string | null;
  email: string | null;
  document_number: string | null;
  notes: string | null;
};

type CounterpartyFinancialRow = {
  counterparty_id: number;
  roles: CounterpartyRoleType[] | null;
  receivable_count: NumericLike; receivable_principal_total: NumericLike; receivable_pending_total: NumericLike;
  payable_count: NumericLike; payable_principal_total: NumericLike; payable_pending_total: NumericLike;
  net_pending_amount: NumericLike; movement_count: NumericLike;
  inflow_total: NumericLike; outflow_total: NumericLike; net_flow_amount: NumericLike;
  last_activity_at: string | null;
};

/** Same persisted summary source used by the web contact overview; no placeholder financial metrics. */
export function mapCounterpartyFromRow(row: CounterpartyDbRow, summary?: CounterpartyFinancialRow): CounterpartyOverview {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    isArchived: row.is_archived,
    isPinned: row.is_pinned ?? false,
    workspaceId: row.workspace_id,
    phone: row.phone ?? null,
    email: row.email ?? null,
    documentNumber: row.document_number ?? null,
    notes: row.notes ?? null,
    roles: (summary?.roles ?? []).filter(Boolean),
    receivableCount: toNum(summary?.receivable_count ?? 0),
    receivablePrincipalTotal: toNum(summary?.receivable_principal_total ?? 0),
    receivablePendingTotal: toNum(summary?.receivable_pending_total ?? 0),
    payableCount: toNum(summary?.payable_count ?? 0),
    payablePrincipalTotal: toNum(summary?.payable_principal_total ?? 0),
    payablePendingTotal: toNum(summary?.payable_pending_total ?? 0),
    netPendingAmount: toNum(summary?.net_pending_amount ?? 0),
    movementCount: toNum(summary?.movement_count ?? 0),
    inflowTotal: toNum(summary?.inflow_total ?? 0),
    outflowTotal: toNum(summary?.outflow_total ?? 0),
    netFlowAmount: toNum(summary?.net_flow_amount ?? 0),
    lastActivityAt: summary?.last_activity_at ?? null,
  };
}

export const FREQUENCY_LABELS: Record<SubscriptionFrequency, string> = {
  daily: "Diario",
  weekly: "Semanal",
  monthly: "Mensual",
  quarterly: "Trimestral",
  yearly: "Anual",
  custom: "Personalizado",
};

// ─── Snapshot query ───────────────────────────────────────────────────────────

export type WorkspaceSnapshot = {
  workspaces: Workspace[];
  accounts: AccountSummary[];
  /** Catálogo completo (activas e inactivas), orden sort_order + name. */
  categories: CategorySummary[];
  /**
   * Diferidos: llegan en una segunda query (ver `fetchWorkspaceDeferred`), no en el
   * primer render. `undefined` = todavía cargando; `[]` = cargó y no hay nada.
   */
  budgets?: BudgetOverview[];
  /** Diferido igual que `budgets`. */
  obligations?: ObligationSummary[];
  subscriptions: SubscriptionSummary[];
  recurringIncome: RecurringIncomeSummary[];
  /** Movimientos posted con subscription_id (analíticas sin query extra). */
  subscriptionPostedMovements: SubscriptionPostedMovement[];
  /** Movimientos posted con category_id (analíticas categorías). */
  categoryPostedMovements: CategoryPostedMovement[];
  /** Complete posted history for contact cashflow; undefined only for an old cache. */
  counterpartyPostedMovements?: CounterpartyPostedMovement[];
  catalogHistoryErrors?: Partial<Record<"categories" | "subscriptions" | "contacts", string>>;
  counterparties: CounterpartyOverview[];
  exchangeRates: ExchangeRateSummary[];
};

export function useUserEntitlementQuery(userId?: string | null, email?: string | null) {
  return useQuery({
    queryKey: ["user-entitlement", userId ?? null, email?.trim().toLowerCase() ?? null],
    meta: { uxBlocking: false },
    enabled: Boolean(supabase && userId),
    staleTime: STALE.medium,
    placeholderData: (previousData) => previousData,
    queryFn: async (): Promise<UserEntitlementSummary> => {
      const fallback = buildFallbackEntitlement(userId, email);
      if (!supabase || !userId) return fallback;

      const { data, error } = await supabase
        .from("user_entitlements")
        .select(
          "user_id, plan_code, pro_access_enabled, billing_status, billing_provider, provider_customer_id, provider_subscription_id, current_period_start, current_period_end, cancel_at_period_end, manual_override",
        )
        .eq("user_id", userId)
        .maybeSingle();

      if (error) {
        const normalized = error.message?.toLowerCase() ?? "";
        const relationMissing =
          normalized.includes("user_entitlements") &&
          (
            normalized.includes("does not exist") ||
            normalized.includes("could not find") ||
            normalized.includes("schema cache")
          );
        if (relationMissing) return fallback;
        throw new Error(error.message ?? "No se pudo comprobar tu plan.");
      }

      if (!data) return fallback;

      const row = data as Record<string, unknown>;
      const planCode = row.plan_code === "pro" ? "pro" : fallback.planCode;
      const proAccessEnabled =
        typeof row.pro_access_enabled === "boolean"
          ? row.pro_access_enabled
          : planCode === "pro" || fallback.proAccessEnabled;

      return {
        userId: typeof row.user_id === "string" ? row.user_id : fallback.userId,
        planCode,
        proAccessEnabled,
        billingStatus: typeof row.billing_status === "string" ? row.billing_status : null,
        billingProvider: typeof row.billing_provider === "string" ? row.billing_provider : null,
        providerCustomerId:
          typeof row.provider_customer_id === "string" ? row.provider_customer_id : null,
        providerSubscriptionId:
          typeof row.provider_subscription_id === "string" ? row.provider_subscription_id : null,
        currentPeriodStart:
          typeof row.current_period_start === "string" ? row.current_period_start : null,
        currentPeriodEnd:
          typeof row.current_period_end === "string" ? row.current_period_end : null,
        cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
        manualOverride: Boolean(row.manual_override),
      } satisfies UserEntitlementSummary;
    },
  });
}

// ─── Mapeadores puros por dominio ─────────────────────────────────────────────
// Extraídos del fetch monolítico para poder refrescar dominios individuales
// (refreshSnapshotDomains) reutilizando exactamente el mismo mapeo.

export function buildAccountSummaries(
  accountRows: any[],
  balanceRows: AccountBalanceRow[],
): AccountSummary[] {
  const balanceMap = new Map<number, AccountBalanceRow>();
  for (const row of balanceRows) balanceMap.set(row.account_id, row);
  return accountRows.map((row: any) => {
    const balance = balanceMap.get(row.id);
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      name: row.name,
      type: row.type,
      currencyCode: row.currency_code,
      openingBalance: toNum(row.opening_balance),
      currentBalance: toNum(balance?.current_balance ?? null),
      currentBalanceInBaseCurrency: toNum(balance?.current_balance ?? null),
      includeInNetWorth: row.include_in_net_worth,
      lastActivity: row.updated_at,
      color: row.color ?? "#6366F1",
      icon: row.icon ?? "wallet",
      isArchived: row.is_archived,
      institutionCode: row.institution_code ?? null,
      // Ciclo de la tarjeta. Solo tiene sentido en type = credit_card; quien lo lea comprueba
      // el tipo, porque la restriccion en la base todavia no existe (ver la migracion).
      statementDay: row.statement_day ?? null,
      paymentDay: row.payment_day ?? null,
      creditLimit: row.credit_limit ?? null,
    };
  });
}

export function applyBaseCurrencyToAccounts(
  accounts: AccountSummary[],
  baseCurrency: string,
  exchangeRates: ExchangeRateSummary[],
): void {
  const rateMap = new Map<string, number>();
  for (const r of exchangeRates) {
    const key = `${r.fromCurrencyCode.toUpperCase()}:${r.toCurrencyCode.toUpperCase()}`;
    if (!rateMap.has(key) && r.rate > 0) rateMap.set(key, r.rate);
  }
  const resolveRate = (from: string, to: string): number => {
    if (from === to) return 1;
    const direct = rateMap.get(`${from}:${to}`);
    if (direct) return direct;
    const inverse = rateMap.get(`${to}:${from}`);
    if (inverse) return 1 / inverse;
    return 1;
  };
  for (const acc of accounts) {
    const from = acc.currencyCode.toUpperCase();
    if (from === baseCurrency) continue;
    acc.currentBalanceInBaseCurrency = acc.currentBalance * resolveRate(from, baseCurrency);
  }
}

export function buildPostedAnalyticsMovements<K extends "categoryId" | "subscriptionId" | "counterpartyId">(
  rows: any[],
  outKey: K,
  rowKey: "category_id" | "subscription_id" | "counterparty_id",
  accountCurrencyMap: Map<number, string>,
  baseCurrency: string,
  exchangeRates: ExchangeRateSummary[],
): Array<
  { id: number; occurredAt: string; sourceAmount: number | null; destinationAmount: number | null; movementType: string; amount: number; amountCurrencyCode: string; amountInBaseCurrency: number | null } & Record<K, number>
> {
  return rows.map((row: any) => {
    const sourceAmount = row.source_amount != null ? toNum(row.source_amount) : null;
    const destinationAmount = row.destination_amount != null ? toNum(row.destination_amount) : null;
    const movementType = row.movement_type as string;
    const amount = catalogMovementAmount({ movementType, sourceAmount, destinationAmount });
    const useDestination = movementActsAsIncome({ movementType, sourceAmount, destinationAmount }) || (movementType === "transfer" && !sourceAmount);
    const amountCurrencyCode =
      !useDestination
        ? accountCurrencyMap.get(row.source_account_id as number) ?? baseCurrency
        : accountCurrencyMap.get(row.destination_account_id as number) ?? baseCurrency;
    return Object.assign({
      id: row.id as number,
      receiptPartIds: Array.isArray(row.receipt_part_ids) ? row.receipt_part_ids as number[] : undefined,
      occurredAt: row.occurred_at as string,
      sourceAmount,
      destinationAmount,
      movementType,
      amount,
      amountCurrencyCode,
      amountInBaseCurrency: convertAmountToWorkspaceBase(amount, amountCurrencyCode, baseCurrency, exchangeRates),
    }, { [outKey]: row[rowKey] as number } as Record<K, number>);
  });
}

/** Catálogo de categorías tal como lo arma el snapshot; lo comparte la copia local (modo sin conexión). */
export function buildCategorySummaries(rows: any[]): CategorySummary[] {
  const names = new Map<number, string>();
  for (const row of rows) names.set(row.id, displayCategoryName(row.name));
  return rows.map((row) => ({
    id: row.id,
    name: displayCategoryName(row.name),
    kind: row.kind,
    isActive: row.is_active,
    workspaceId: row.workspace_id,
    parentId: row.parent_id,
    defaultSpendTypeId: row.default_spend_type_id ?? null,
    parentName: row.parent_id != null ? names.get(row.parent_id) ?? null : null,
    color: row.color,
    icon: row.icon,
    sortOrder: row.sort_order ?? 0,
    isSystem: row.is_system ?? false,
    isPinned: row.is_pinned ?? false,
  }));
}

export async function fetchWorkspaceSnapshot(
  userId: string,
  activeWorkspaceId: number,
): Promise<WorkspaceSnapshot> {
  if (!supabase) throw new Error("Supabase no está configurado.");

  const reader = supabase;
  const lab = {
    development: typeof __DEV__ !== "undefined" && __DEV__,
    url: supabaseUrl,
    spaces: process.env.EXPO_PUBLIC_D1_LAB_SPACES,
  };
  const localAtStart = offlineRuntime.canReadLocal(activeWorkspaceId);
  function checkMirrorOwner() {
    if ((localAtStart || offlineRuntime.canReadLocal(activeWorkspaceId)) &&
        !offlineRuntime.ownsLocalMirror(userId, activeWorkspaceId)) {
      throw new Error("Cambió la sesión o el espacio durante la carga.");
    }
  }
  checkMirrorOwner();
  async function catalog<T>(
    table: "accounts" | "categories" | "counterparties" | "subscriptions" | "recurring_income",
    remote: () => PromiseLike<T>,
  ) {
    // La comparación D1 necesita su referencia de PostgreSQL aun con SQLite disponible.
    if (localAtStart && !(table === "accounts" && accountReader(lab, activeWorkspaceId) === "d1")) {
      const local = await offlineRuntime.listRows(activeWorkspaceId, table).catch(() => null);
      checkMirrorOwner();
      if (local !== null) {
        if (local.some(row => row.workspace_id !== activeWorkspaceId)) throw new Error("Copia local de otro espacio.");
        const data: Record<string, unknown>[] = local;
        return { data, error: null };
      }
    }
    return remote();
  }
  const readHistory = createCatalogHistoryReader(supabase, activeWorkspaceId);
  const [
    membershipsResult,
    workspacesResult,
    accountsResult,
    accountBalancesResult,
    categoriesResult,
    counterpartiesResult,
    counterpartyFinancialResult,
    subscriptionsResult,
    recurringIncomeResult,
    subscriptionMovementsResult,
    categoryMovementsResult,
    counterpartyMovementsResult,
    exchangeRatesResult,
  ] = await Promise.all([
    supabase
      .from("workspace_members")
      .select("workspace_id, role, is_default_workspace, joined_at")
      .eq("user_id", userId),
    supabase.from("workspaces").select("id, owner_user_id, name, kind, base_currency_code, description, is_archived"),
    catalog("accounts", () => reader
      .from("accounts")
      .select("id, workspace_id, name, type, currency_code, opening_balance, include_in_net_worth, color, icon, is_archived, sort_order, institution_code, statement_day, payment_day, credit_limit, created_at, updated_at")
      .eq("workspace_id", activeWorkspaceId)
      .order("sort_order", { ascending: true })),
    supabase
      .from("v_account_balances")
      .select("account_id, workspace_id, current_balance")
      .eq("workspace_id", activeWorkspaceId),
    catalog("categories", () => reader
      .from("categories")
      .select("id, workspace_id, name, kind, parent_id, color, icon, sort_order, is_system, is_active, is_pinned, default_spend_type_id, created_at, updated_at")
      .eq("workspace_id", activeWorkspaceId)
      .order("sort_order", { ascending: true })
      .order("name", { ascending: true })),
    catalog("counterparties", () => reader
      .from("counterparties")
      .select("id, workspace_id, name, type, is_archived, is_pinned, phone, email, document_number, notes")
      .eq("workspace_id", activeWorkspaceId)
      .order("is_archived", { ascending: true })
      .order("is_pinned", { ascending: false })
      .order("name", { ascending: true })),
    supabase
      .from("v_counterparty_summary")
      .select("workspace_id, counterparty_id, roles, receivable_count, receivable_principal_total, receivable_pending_total, payable_count, payable_principal_total, payable_pending_total, net_pending_amount, movement_count, inflow_total, outflow_total, net_flow_amount, last_activity_at")
      .eq("workspace_id", activeWorkspaceId),
    catalog("subscriptions", () => reader
      .from("subscriptions")
      .select("id, workspace_id, name, vendor_party_id, account_id, category_id, currency_code, amount, frequency, interval_count, day_of_month, day_of_week, start_date, next_due_date, end_date, status, remind_days_before, auto_create_movement, description, notes, is_pinned")
      .eq("workspace_id", activeWorkspaceId)
      .order("next_due_date", { ascending: true })),
    catalog("recurring_income", () => reader
      .from("recurring_income")
      .select("id, workspace_id, name, payer_party_id, account_id, category_id, currency_code, amount, gross_amount, deductions, scheduled_changes, frequency, interval_count, day_of_month, day_of_week, start_date, next_expected_date, end_date, status, remind_days_before, description, notes, is_pinned")
      .eq("workspace_id", activeWorkspaceId)
      .order("next_expected_date", { ascending: true })),
    readHistory("subscription_id").catch((error: unknown) => ({ data: [], error })),
    readHistory("category_id").catch((error: unknown) => ({ data: [], error })),
    readHistory("counterparty_id").catch((error: unknown) => ({ data: [], error })),
    supabase
      .from("v_latest_exchange_rates")
      .select("from_currency_code, to_currency_code, rate, effective_at"),
  ]);

  const coreResults = [
    [membershipsResult, "membresías"],
    [workspacesResult, "workspaces"],
    [accountsResult, "cuentas"],
    [accountBalancesResult, "saldos"],
    [categoriesResult, "categorías"],
    [counterpartiesResult, "contrapartes"],
    [counterpartyFinancialResult, "resumen de contactos"],
    [subscriptionsResult, "suscripciones"],
    [recurringIncomeResult, "ingresos fijos"],
    [exchangeRatesResult, "tipos de cambio"],
  ] as const;
  for (const [result, label] of coreResults) {
    if (result.error) {
      throw new Error(
        formatSupabaseError(result.error) || `Error al cargar ${label}`,
      );
    }
  }

  // Build workspace list
  const memberRows = (membershipsResult.data ?? []) as WorkspaceMemberRow[];
  const workspaceRows = (workspacesResult.data ?? []) as WorkspaceRow[];
  const memberWorkspaceIds = new Set(memberRows.map((m) => m.workspace_id));
  const workspaces: Workspace[] = workspaceRows
    .filter((w) => memberWorkspaceIds.has(w.id))
    .map((w) => {
      const member = memberRows.find((m) => m.workspace_id === w.id)!;
      return mapWorkspace(w, member);
    });

  const categoryRowsRaw = (await withLocalRows(activeWorkspaceId, "categories", categoriesResult.data ?? [])) as {
    id: number;
    workspace_id: number;
    name: string;
    kind: CategorySummary["kind"];
    parent_id: number | null;
    color: string | null;
    icon: string | null;
    sort_order: number;
    is_system: boolean;
    is_active: boolean;
    is_pinned?: boolean | null;
    created_at: string;
    updated_at: string;
  }[];
  const categoryIdToName = new Map<number, string>();
  for (const row of categoryRowsRaw) categoryIdToName.set(row.id, displayCategoryName(row.name));
  const categoryMap = categoryIdToName;
  const categories: CategorySummary[] = buildCategorySummaries(categoryRowsRaw);

  const counterpartyMap = new Map<number, string>();
  const counterpartyFinancialById = new Map(((counterpartyFinancialResult.data ?? []) as CounterpartyFinancialRow[]).map((row) => [row.counterparty_id, row]));
  // Modo sin conexión (beta): con movimientos sin enviar, lo que entró y salió de cada contacto se calcula en el teléfono.
  const counterparties: CounterpartyOverview[] = await withLocalCounterpartyMovements(
    activeWorkspaceId,
    (await withLocalRows(activeWorkspaceId, "counterparties", counterpartiesResult.data ?? [])).map((row: any) => {
      const mapped = mapCounterpartyFromRow(row as CounterpartyDbRow, counterpartyFinancialById.get(row.id));
      counterpartyMap.set(mapped.id, mapped.name);
      return mapped;
    }),
  );

  const accountRows = await selectLabAccounts(lab, activeWorkspaceId, accountsResult.data ?? [], async body => {
    const { data, error } = await reader.functions.invoke("pull_changes", { body });
    if (error) throw new Error("No se pudo comprobar la réplica local de cuentas.");
    return data;
  });
  const accounts: AccountSummary[] = buildAccountSummaries(
    (await withLocalRows(activeWorkspaceId, "accounts", accountRows)) as any[],
    await withLocalBalanceRows(activeWorkspaceId, (accountBalancesResult.data ?? []) as AccountBalanceRow[]),
  );

  const accountMap = new Map<number, string>();
  for (const acc of accounts) accountMap.set(acc.id, acc.name);
  const accountCurrencyMap = new Map<number, string>();
  for (const acc of accounts) accountCurrencyMap.set(acc.id, acc.currencyCode.toUpperCase());

  const exchangeRates: ExchangeRateSummary[] = (exchangeRatesResult.data ?? []).map(
    (row: any) => ({
      fromCurrencyCode: (row as ExchangeRateRow).from_currency_code,
      toCurrencyCode: (row as ExchangeRateRow).to_currency_code,
      rate: toNum((row as ExchangeRateRow).rate),
      effectiveAt: (row as ExchangeRateRow).effective_at,
    }),
  );

  const activeWsRow = workspaceRows.find((w) => w.id === activeWorkspaceId);
  const baseCurrency = (activeWsRow?.base_currency_code ?? "PEN").toUpperCase();

  applyBaseCurrencyToAccounts(accounts, baseCurrency, exchangeRates);

  // Estos historiales solo enriquecen analítica; un fallo no debe bloquear los datos core.
  const subscriptionPostedMovements: SubscriptionPostedMovement[] = subscriptionMovementsResult.error
    ? []
    : buildPostedAnalyticsMovements(
        (subscriptionMovementsResult.data ?? []) as any[],
        "subscriptionId",
        "subscription_id",
        accountCurrencyMap,
        baseCurrency,
        exchangeRates,
      );

  const categoryPostedMovements: CategoryPostedMovement[] = categoryMovementsResult.error
    ? []
    : buildPostedAnalyticsMovements(
        (categoryMovementsResult.data ?? []) as any[],
        "categoryId",
        "category_id",
        accountCurrencyMap,
        baseCurrency,
        exchangeRates,
      );

  const counterpartyPostedMovements = counterpartyMovementsResult.error ? undefined : buildPostedAnalyticsMovements(
    counterpartyMovementsResult.data, "counterpartyId", "counterparty_id",
    accountCurrencyMap, baseCurrency, exchangeRates,
  );

  const subscriptions: SubscriptionSummary[] = (await withLocalRows(activeWorkspaceId, "subscriptions", subscriptionsResult.data ?? [])).map(
    (row: any) =>
      mapSubscription(
        row as SubscriptionRow,
        categoryMap,
        counterpartyMap,
        accountMap,
        FREQUENCY_LABELS,
        baseCurrency,
        exchangeRates,
      ),
  );
  const recurringIncome: RecurringIncomeSummary[] = (await withLocalRows(activeWorkspaceId, "recurring_income", recurringIncomeResult.data ?? [])).map(
    (row: any) =>
      mapRecurringIncome(
        row as RecurringIncomeRow,
        categoryMap,
        counterpartyMap,
        accountMap,
        FREQUENCY_LABELS,
        baseCurrency,
        exchangeRates,
      ),
  );

  checkMirrorOwner();
  if ((localAtStart || offlineRuntime.canReadLocal(activeWorkspaceId)) &&
      (!memberWorkspaceIds.has(activeWorkspaceId) || !activeWsRow)) {
    throw new Error("No se pudo confirmar el acceso al espacio.");
  }

  // budgets y obligations NO se piden aquí: viven en `fetchWorkspaceDeferred` y se mergean
  // en `useWorkspaceSnapshotQuery`. Mantenerlos fuera del primer render es el punto del split.
  return {
    workspaces,
    accounts,
    categories,
    subscriptions,
    recurringIncome,
    subscriptionPostedMovements,
    categoryPostedMovements,
    counterpartyPostedMovements,
    catalogHistoryErrors: {
      ...(categoryMovementsResult.error ? { categories: "No se pudo cargar el historial completo de categorías." } : {}),
      ...(subscriptionMovementsResult.error ? { subscriptions: "No se pudo cargar el historial completo de suscripciones." } : {}),
      ...(counterpartyMovementsResult.error ? { contacts: "No se pudo cargar el historial completo de contactos." } : {}),
    },
    counterparties,
    exchangeRates,
  };
}

// ─── Parte diferida del snapshot (obligaciones + presupuestos) ────────────────

/**
 * Obligaciones y presupuestos: la mitad cara del snapshot (4 consultas, una de
 * ellas encadenada) que antes bloqueaba el primer render y competía con el POST
 * de un movimiento aunque el usuario nunca abriera esos módulos.
 */
export type WorkspaceDeferred = {
  budgets: BudgetOverview[];
  obligations: ObligationSummary[];
};

export async function fetchWorkspaceDeferred(
  activeWorkspaceId: number,
  counterpartyMap: Map<number, string>,
): Promise<WorkspaceDeferred> {
  if (!supabase) throw new Error("Supabase no está configurado.");

  const [budgetsResult, obligationsResult, obligationTextMetaResult] = await Promise.all([
    supabase
      .from("v_budget_progress")
      .select("id, workspace_id, created_by_user_id, updated_by_user_id, name, period_start, period_end, currency_code, category_id, category_name, account_id, account_name, spend_type_id, spend_type_name, scope_kind, scope_label, limit_amount, spent_amount, remaining_amount, used_percent, alert_percent, movement_count, rollover_enabled, recurrence, notes, is_active, is_near_limit, is_over_limit, is_pinned, created_at, updated_at")
      .eq("workspace_id", activeWorkspaceId)
      .eq("is_active", true),
    supabase
      .from("v_obligation_summary")
      .select("*")
      .eq("workspace_id", activeWorkspaceId),
    // Descripción/notas desde la tabla base: v_obligation_summary a veces no incluye estas columnas.
    supabase
      .from("obligations")
      .select("id, description, notes")
      .eq("workspace_id", activeWorkspaceId),
  ]);

  const deferredResults = [
    [budgetsResult, "presupuestos"],
    [obligationsResult, "obligaciones"],
    [obligationTextMetaResult, "descripciones de obligaciones"],
  ] as const;
  for (const [result, label] of deferredResults) {
    if (result.error) {
      throw new Error(formatSupabaseError(result.error) || `Error al cargar ${label}`);
    }
  }

  // obligation_events no tiene workspace_id en el esquema: filtrar eventos por obligaciones del workspace
  const obligationRowsForEvents = (obligationsResult.data ?? []) as ObligationSummaryRow[];
  const obligationIdsForEvents = obligationRowsForEvents.map((r) => r.id);
  let obligationEventRows: ObligationEventRow[] = [];
  if (obligationIdsForEvents.length > 0) {
    const { data: evData, error: evError } = await supabase
      .from("obligation_events")
      .select(
        "id, obligation_id, event_type, event_date, created_at, amount, installment_no, reason, description, notes, movement_id, created_by_user_id, metadata",
      )
      .in("obligation_id", obligationIdsForEvents)
      .order("event_date", { ascending: false })
      .order("id", { ascending: false });
    if (evError) throw new Error(evError.message ?? "Error al cargar eventos de obligaciones");
    obligationEventRows = (evData ?? []) as ObligationEventRow[];
  }

  // Modo sin conexión (beta): con gastos o presupuestos sin enviar, el avance se calcula en el teléfono.
  const budgetRows = await withLocalBudgetRows(activeWorkspaceId, budgetsResult.data ?? [], async () => {
    const { data, error } = await supabase!
      .from("v_latest_exchange_rates")
      .select("from_currency_code, to_currency_code, rate");
    if (error) throw error;
    return (data ?? []) as Array<{ from_currency_code: string; to_currency_code: string; rate: number | string }>;
  });
  const budgets: BudgetOverview[] = budgetRows.map((row: any) =>
    mapBudget(row as BudgetProgressRow),
  );

  const obligationTextMetaById = new Map<
    number,
    { description: string | null; notes: string | null }
  >();
  for (const r of obligationTextMetaResult.data ?? []) {
    const row = r as { id: number; description: string | null; notes: string | null };
    obligationTextMetaById.set(row.id, {
      description: row.description,
      notes: row.notes,
    });
  }

  const obligations: ObligationSummary[] = (obligationsResult.data ?? []).map((row: any) => {
    const mapped = mapObligation(row as ObligationSummaryRow, obligationEventRows, counterpartyMap);
    const meta = obligationTextMetaById.get(row.id as number);
    if (!meta) return mapped;
    return {
      ...mapped,
      description: meta.description ?? mapped.description ?? null,
      notes: meta.notes ?? mapped.notes ?? null,
    };
  });

  // Modo sin conexión (beta): definiciones de obligaciones creadas o editadas sin enviar.
  return { budgets, obligations: await withLocalObligations(activeWorkspaceId, obligations, counterpartyMap) };
}

function maxIsoDate(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a >= b ? a : b;
}

/** Lista enriquecida (conteos, última actividad) — pantalla Categorías. */
export async function fetchCategoriesOverview(workspaceId: number): Promise<CategoryOverview[]> {
  if (!supabase) throw new Error("Supabase no está configurado.");

  // Modo sin conexión (beta): con la copia local lista no se pide nada al servidor (sin red esas consultas
  // fallan y la pantalla decía "no se pudieron cargar las categorías"). Lo que sigue arma lo mismo con filas locales.
  const [localCategoryRows, localSubscriptionRows, localActivity] = await Promise.all([
    offlineRuntime.listRows(workspaceId, "categories").catch(() => null),
    offlineRuntime.listRows(workspaceId, "subscriptions").catch(() => null),
    offlineRuntime.categoryMovementActivity(workspaceId).catch(() => null),
  ]);
  const useLocalRows = Boolean(localCategoryRows && localSubscriptionRows && localActivity);
  const [catRes, movRes, subRes] = (useLocalRows
    ? await Promise.all([
        Promise.resolve({ data: localCategoryRows, error: null }),
        Promise.resolve({ data: [], error: null }),
        Promise.resolve({ data: localSubscriptionRows, error: null }),
      ])
    : await Promise.all([
    supabase
      .from("categories")
      .select("id, workspace_id, name, kind, parent_id, color, icon, sort_order, is_system, is_active, is_pinned, default_spend_type_id, created_at, updated_at")
      .eq("workspace_id", workspaceId)
      .order("sort_order", { ascending: true })
      .order("name", { ascending: true }),
    localActivity ? { data: [], error: null } : fetchCatalogMovementRows(supabase, workspaceId, "category_id", false),
    supabase
      .from("subscriptions")
      .select("category_id, updated_at")
      .eq("workspace_id", workspaceId)
      .not("category_id", "is", null),
  ])) as [any, any, any];

  if (catRes.error) throw new Error(catRes.error.message ?? "Error al cargar categorías");

  // Modo sin conexión (beta): categorías y suscripciones de la copia local cuando está lista.
  const localCategories = await withLocalRows(workspaceId, "categories", catRes.data ?? []);
  const localSubscriptions = await withLocalRows(workspaceId, "subscriptions", (subRes.data ?? []) as Array<Record<string, unknown>>);
  const subscriptionRows = (localSubscriptions as Array<Record<string, unknown>>).filter((row) => row.category_id != null);
  const rows = localCategories as unknown as {
    id: number;
    workspace_id: number;
    name: string;
    kind: CategorySummary["kind"];
    parent_id: number | null;
    color: string | null;
    icon: string | null;
    sort_order: number;
    is_system: boolean;
    is_active: boolean;
    is_pinned?: boolean | null;
    created_at: string;
    updated_at: string;
  }[];

  const idToName = new Map<number, string>();
  for (const r of rows) idToName.set(r.id, r.name);

  const movementCount = new Map<number, number>();
  const movementLast = new Map<number, string>();
  if (localActivity) {
    for (const row of localActivity) {
      movementCount.set(row.category_id, row.total);
      movementLast.set(row.category_id, row.last);
    }
  } else if (!movRes.error) {
    for (const m of movRes.data ?? []) {
      const row = m as { category_id: number; occurred_at: string };
      const cid = row.category_id;
      movementCount.set(cid, (movementCount.get(cid) ?? 0) + 1);
      const prev = movementLast.get(cid);
      if (!prev || row.occurred_at > prev) movementLast.set(cid, row.occurred_at);
    }
  }

  const subscriptionCount = new Map<number, number>();
  const subscriptionLast = new Map<number, string>();
  if (!subRes.error) {
    for (const s of subscriptionRows) {
      const row = s as unknown as { category_id: number; updated_at: string };
      const cid = row.category_id;
      subscriptionCount.set(cid, (subscriptionCount.get(cid) ?? 0) + 1);
      const prev = subscriptionLast.get(cid);
      if (!prev || row.updated_at > prev) subscriptionLast.set(cid, row.updated_at);
    }
  }

  return rows.map((row): CategoryOverview => {
    const mc = movementCount.get(row.id) ?? 0;
    const sc = subscriptionCount.get(row.id) ?? 0;
    let lastActivityAt = maxIsoDate(movementLast.get(row.id), subscriptionLast.get(row.id));
    lastActivityAt = maxIsoDate(lastActivityAt, row.updated_at);

    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      isActive: row.is_active,
      workspaceId: row.workspace_id,
      parentId: row.parent_id,
    defaultSpendTypeId: (row as { default_spend_type_id?: number | null }).default_spend_type_id ?? null,
      parentName: row.parent_id != null ? idToName.get(row.parent_id) ?? null : null,
      color: row.color,
      icon: row.icon,
      sortOrder: row.sort_order ?? 0,
      isSystem: row.is_system ?? false,
      isPinned: row.is_pinned ?? false,
      movementCount: mc,
      subscriptionCount: sc,
      lastActivityAt,
    };
  });
}

export function useCategoriesOverviewQuery(profile: AppProfile | null, workspaceId: number | null) {
  const localReady = useOfflineLocalReady(workspaceId);
  return useQuery({
    queryKey: ["categories-overview", workspaceId, profile?.id],
    networkMode: localReady ? "always" : "online",
    queryFn: () => fetchCategoriesOverview(workspaceId!),
    enabled: Boolean(profile?.id && workspaceId),
    staleTime: STALE.medium,
    retry: 1,
  });
}

// ─── Workspace list init (no activeWorkspaceId needed) ────────────────────────

export async function fetchUserWorkspaces(userId: string) {
  if (!supabase) throw new Error("Supabase no está configurado.");
  const [membershipsResult, workspacesResult] = await Promise.all([
    supabase.from("workspace_members").select("workspace_id, role, is_default_workspace, joined_at").eq("user_id", userId),
    supabase.from("workspaces").select("id, owner_user_id, name, kind, base_currency_code, description, is_archived"),
  ]);
  if (membershipsResult.error) {
    throw new Error(
      formatSupabaseError(membershipsResult.error) || "No se pudieron cargar las membresías del usuario.",
    );
  }
  if (workspacesResult.error) {
    throw new Error(
      formatSupabaseError(workspacesResult.error) || "No se pudieron cargar los workspaces del usuario.",
    );
  }
  const memberRows = (membershipsResult.data ?? []) as WorkspaceMemberRow[];
  const workspaceRows = (workspacesResult.data ?? []) as WorkspaceRow[];
  const memberIds = new Set(memberRows.map((m) => m.workspace_id));
  return workspaceRows
    .filter((w) => memberIds.has(w.id))
    .map((w) => mapWorkspace(w, memberRows.find((m) => m.workspace_id === w.id)!));
}

export function useUserWorkspacesQuery(userId: string | null | undefined) {
  return useQuery({
    queryKey: ["user-workspaces", userId],
    queryFn: () => fetchUserWorkspaces(userId!),
    enabled: Boolean(userId),
    staleTime: STALE.medium,
    retry: 1,
  });
}

/**
 * La parte diferida cuelga del MISMO prefijo que el núcleo a propósito: las ~40
 * `invalidateQueries({ queryKey: ["workspace-snapshot"] })` repartidas por la app
 * siguen invalidando ambas sin tocar una sola de esas líneas. El precio es que
 * quien manipula el cache por prefijo hace match con las dos entradas y debe
 * discriminarlas con `isCoreSnapshot`.
 */
export function workspaceDeferredQueryKey(
  activeWorkspaceId: number | null,
  profileId?: string | null,
) {
  return ["workspace-snapshot", activeWorkspaceId, profileId, "deferred"] as const;
}

export { isCoreSnapshot };

export function useWorkspaceSnapshotQuery(
  profile: AppProfile | null,
  activeWorkspaceId: number | null,
  options?: { deferred?: boolean },
) {
  // Por defecto se carga todo: solo las pantallas que no leen obligaciones ni
  // presupuestos pasan `deferred: false`.
  const deferredEnabled = options?.deferred ?? true;

  const core = useQuery({
    queryKey: ["workspace-snapshot", activeWorkspaceId, profile?.id],
    queryFn: () => fetchWorkspaceSnapshot(profile!.id, activeWorkspaceId!),
    enabled: Boolean(profile?.id && activeWorkspaceId),
    // No heredar placeholderData global: al cambiar de workspace nunca se deben pintar datos
    // del anterior mientras carga la nueva key. Las refetch de la misma key ya conservan data.
    placeholderData: undefined,
    // 30s: snapshot core (saldos, categorías). Al entrar a un módulo, si pasaron
    // >30s refetch en background conservando el cache de esa misma key. Al volver de
    // background o con un push, useForegroundDataRefresh refresca los dominios calientes.
    staleTime: STALE.short,
    refetchOnReconnect: true,
    retry: 1,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 10_000),
  });

  const coreReady = Boolean(core.data);
  const deferred = useQuery({
    queryKey: workspaceDeferredQueryKey(activeWorkspaceId, profile?.id),
    // Depende del núcleo para el mapa de contrapartes que `mapObligation` necesita;
    // encadenarlo así es justo lo que saca estas 4 consultas del camino crítico.
    queryFn: () => {
      const cached = queryClient.getQueryData<WorkspaceSnapshot>([
        "workspace-snapshot",
        activeWorkspaceId,
        profile?.id,
      ]);
      const counterpartyMap = new Map<number, string>();
      for (const cp of cached?.counterparties ?? []) counterpartyMap.set(cp.id, cp.name);
      return fetchWorkspaceDeferred(activeWorkspaceId!, counterpartyMap);
    },
    enabled: Boolean(profile?.id && activeWorkspaceId && deferredEnabled && coreReady),
    placeholderData: undefined,
    staleTime: STALE.short,
    refetchOnReconnect: true,
    retry: 1,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 10_000),
  });

  const coreData = core.data;
  const deferredData = deferred.data;
  const data = useMemo<WorkspaceSnapshot | undefined>(() => {
    if (!coreData) return undefined;
    if (!deferredData) return coreData;
    return { ...coreData, budgets: deferredData.budgets, obligations: deferredData.obligations };
  }, [coreData, deferredData]);

  const refetch = useCallback(async () => {
    const [coreResult] = await Promise.all([
      core.refetch(),
      deferredEnabled ? deferred.refetch() : Promise.resolve(null),
    ]);
    return coreResult;
  }, [core, deferred, deferredEnabled]);

  /** Reintento manual de SOLO la parte diferida, para el botón del estado de error. */
  const retryDeferred = useCallback(() => {
    void deferred.refetch();
  }, [deferred]);

  /**
   * `deferredLoading` decía "cargando" mientras NO hubiera datos — incluyera o no la causa un
   * fallo definitivo. Con `retry: 1`, dos intentos fallidos dejaban la consulta en error y
   * quieta, pero la pantalla seguía viendo "sin datos" y pintaba el skeleton para siempre: el
   * usuario se quedaba mirando girar la lista de créditos y deudas hasta salir y volver a entrar.
   *
   * Medido en app_error_logs: la consulta diferida falla 1-2 veces por día, todos los días, desde
   * hace semanas (AbortError sobre la key `workspace-snapshot … deferred`).
   *
   * Apagar el skeleton a secas no valía: la pantalla habría dicho "Sin créditos ni deudas"
   * teniéndolos, que en una app de finanzas es peor que una espera. De ahí `deferredFailed`, que
   * deja a la pantalla distinguir "no hay nada" de "no se pudo cargar" y ofrecer reintentar.
   */
  const deferredSettledEmpty = deferredEnabled && !deferredData;

  return {
    data,
    isLoading: core.isLoading,
    /** Obligaciones y presupuestos todavía en vuelo: gatear skeletons con esto. */
    deferredLoading: deferredSettledEmpty && !deferred.isError,
    /** Se intentó, se agotaron los reintentos y no hay datos: pintar error con reintentar. */
    deferredFailed: deferredSettledEmpty && deferred.isError,
    retryDeferred,
    isFetching: core.isFetching || deferred.isFetching,
    isRefetching: core.isRefetching || deferred.isRefetching,
    isError: core.isError,
    error: core.error,
    dataUpdatedAt: core.dataUpdatedAt,
    refetchCore: core.refetch,
    refetch,
  };
}

// ─── Refetch selectivo por dominio (Fase 3 del plan de fluidez) ──────────────

export type SnapshotRefreshDomain =
  | "accounts"
  | "budgets"
  | "categoryMovements"
  | "subscriptionMovements"
  | "counterpartyMovements";

/**
 * Refresca SOLO los dominios afectados por una mutación caliente (2-5 queries)
 * y mergea al cache del snapshot, en vez de invalidarlo completo (~16 queries).
 * La re-sincronización total sigue garantizada por staleTime (STALE.short): el
 * siguiente mount/focus de cualquier consumidor refetchea el snapshot entero.
 * Ante cualquier problema (sin cache, error de red/tabla) cae al comportamiento
 * previo: invalidación completa.
 */
export async function refreshSnapshotDomains(
  queryClient: QueryClient,
  workspaceId: number,
  domains: SnapshotRefreshDomain[],
): Promise<void> {
  try {
    if (!supabase) throw new Error("supabase no disponible");
    // El prefijo también matchea la entrada diferida (obligaciones/presupuestos),
    // que no tiene `workspaces` ni `accounts`: filtrarla o se toma por el núcleo.
    const entries = queryClient.getQueriesData({
      queryKey: ["workspace-snapshot", workspaceId],
    });
    const current = entries.map(([, data]) => data).find(isCoreSnapshot);
    if (!current) throw new Error("snapshot no cacheado");
    const baseCurrency = (
      current.workspaces.find((w) => w.id === workspaceId)?.baseCurrencyCode ?? "PEN"
    ).toUpperCase();

    const wantsAccounts = domains.includes("accounts");
    const wantsBudgets = domains.includes("budgets");
    const wantsCatMovs = domains.includes("categoryMovements");
    const wantsSubMovs = domains.includes("subscriptionMovements");
    const wantsContactMovs = domains.includes("counterpartyMovements");
    const historyColumns: CatalogColumn[] = [];
    if (wantsCatMovs) historyColumns.push("category_id");
    if (wantsSubMovs) historyColumns.push("subscription_id");
    if (wantsContactMovs) historyColumns.push("counterparty_id");
    const readHistory = createCatalogHistoryReader(supabase, workspaceId, historyColumns);

    const [accountsRes, balancesRes, budgetsRes, catMovsRes, subMovsRes, contactMovsRes] = await Promise.all([
      wantsAccounts
        ? supabase
            .from("accounts")
            .select("id, workspace_id, name, type, currency_code, opening_balance, include_in_net_worth, color, icon, is_archived, sort_order, institution_code, statement_day, payment_day, credit_limit, created_at, updated_at")
            .eq("workspace_id", workspaceId)
            .order("sort_order", { ascending: true })
        : Promise.resolve(null),
      wantsAccounts
        ? supabase
            .from("v_account_balances")
            .select("account_id, workspace_id, current_balance")
            .eq("workspace_id", workspaceId)
        : Promise.resolve(null),
      wantsBudgets
        ? supabase
            .from("v_budget_progress")
            .select("id, workspace_id, created_by_user_id, updated_by_user_id, name, period_start, period_end, currency_code, category_id, category_name, account_id, account_name, spend_type_id, spend_type_name, scope_kind, scope_label, limit_amount, spent_amount, remaining_amount, used_percent, alert_percent, movement_count, rollover_enabled, recurrence, notes, is_active, is_near_limit, is_over_limit, is_pinned, created_at, updated_at")
            .eq("workspace_id", workspaceId)
            .eq("is_active", true)
        : Promise.resolve(null),
      wantsCatMovs ? readHistory("category_id") : null,
      wantsSubMovs ? readHistory("subscription_id") : null,
      wantsContactMovs ? readHistory("counterparty_id") : null,
    ]);

    const patch: Partial<WorkspaceSnapshot> = {};
    const historyErrors = { ...current.catalogHistoryErrors };
    if (wantsCatMovs) delete historyErrors.categories;
    if (wantsSubMovs) delete historyErrors.subscriptions;
    if (wantsContactMovs) delete historyErrors.contacts;
    patch.catalogHistoryErrors = historyErrors;
    if (accountsRes && balancesRes) {
      if (accountsRes.error) throw accountsRes.error;
      if (balancesRes.error) throw balancesRes.error;
      const accounts = buildAccountSummaries(
        (await withLocalRows(workspaceId, "accounts", accountsRes.data ?? [])) as any[],
        await withLocalBalanceRows(workspaceId, (balancesRes.data ?? []) as AccountBalanceRow[]),
      );
      applyBaseCurrencyToAccounts(accounts, baseCurrency, current.exchangeRates);
      patch.accounts = accounts;
    }
    // Los presupuestos viven en la entrada diferida, no en el núcleo.
    let budgetsPatch: BudgetOverview[] | null = null;
    if (budgetsRes) {
      if (budgetsRes.error) throw budgetsRes.error;
      const budgetRows = await withLocalBudgetRows(workspaceId, budgetsRes.data ?? [], async () =>
        current.exchangeRates.map((rate) => ({
          from_currency_code: rate.fromCurrencyCode,
          to_currency_code: rate.toCurrencyCode,
          rate: rate.rate,
        })),
      );
      budgetsPatch = budgetRows.map((row: any) => mapBudget(row as BudgetProgressRow));
    }
    if (catMovsRes || subMovsRes || contactMovsRes) {
      const accountsForCurrency = patch.accounts ?? current.accounts;
      const accountCurrencyMap = new Map<number, string>();
      for (const acc of accountsForCurrency) accountCurrencyMap.set(acc.id, acc.currencyCode.toUpperCase());
      if (catMovsRes) {
        if (catMovsRes.error) throw catMovsRes.error;
        patch.categoryPostedMovements = buildPostedAnalyticsMovements(
          (catMovsRes.data ?? []) as any[],
          "categoryId",
          "category_id",
          accountCurrencyMap,
          baseCurrency,
          current.exchangeRates,
        );
      }
      if (subMovsRes) {
        if (subMovsRes.error) throw subMovsRes.error;
        patch.subscriptionPostedMovements = buildPostedAnalyticsMovements(
          (subMovsRes.data ?? []) as any[],
          "subscriptionId",
          "subscription_id",
          accountCurrencyMap,
          baseCurrency,
          current.exchangeRates,
        );
      }
      if (contactMovsRes) patch.counterpartyPostedMovements = buildPostedAnalyticsMovements(
        contactMovsRes.data, "counterpartyId", "counterparty_id", accountCurrencyMap, baseCurrency, current.exchangeRates,
      );
    }

    // Una sola pasada sobre el prefijo: cada entrada recibe el patch que le toca.
    queryClient.setQueriesData<unknown>(
      { queryKey: ["workspace-snapshot", workspaceId] },
      (old: unknown) => {
        if (!old) return old;
        if (isCoreSnapshot(old)) return { ...old, ...patch };
        if (budgetsPatch) return { ...(old as WorkspaceDeferred), budgets: budgetsPatch };
        return old;
      },
    );
  } catch {
    // Fallback: comportamiento previo (refetch completo del snapshot).
    void queryClient.invalidateQueries({ queryKey: ["workspace-snapshot"] });
  }
}

// ─── Dashboard movements query ────────────────────────────────────────────────

import type { DashboardAnalyticsBundle, DashboardMovementRow } from "../../features/dashboard/lib/dashboard-row";
export type { DashboardAnalyticsBundle, DashboardMovementRow };

export type PersistMovementAnalyticsSignalInput = {
  movementId: number;
  normalizedDescription?: string | null;
  merchantGuess?: string | null;
  suggestedCategoryId?: number | null;
  suggestedCategoryConfidence?: number | null;
  anomalyScore?: number | null;
  signalReasons?: string[];
  analyticsVersion?: string;
};

export type PersistWorkspaceAnalyticsSnapshotInput = {
  snapshotKind: string;
  periodKey: string;
  expectedBalance?: number | null;
  conservativeBalance?: number | null;
  optimisticBalance?: number | null;
  committedInflow?: number | null;
  committedOutflow?: number | null;
  variableIncomeProjection?: number | null;
  variableExpenseProjection?: number | null;
  confidence?: number | null;
  metadata?: JsonValue | null;
  analyticsVersion?: string;
};

export type PersistDashboardAnalyticsInput = {
  signals: PersistMovementAnalyticsSignalInput[];
  snapshot?: PersistWorkspaceAnalyticsSnapshotInput | null;
};

export type PersistLearningFeedbackInput = {
  movementId: number;
  feedbackKind: "accepted_category_suggestion" | "rejected_category_suggestion" | "manual_category_change";
  normalizedDescription?: string | null;
  previousCategoryId?: number | null;
  acceptedCategoryId?: number | null;
  confidence?: number | null;
  source?: string;
  metadata?: JsonValue | null;
};

/**
 * Ventana de la query base del dashboard.
 *
 * Se exporta porque quien mide promedios o medianas sobre estos movimientos necesita saber
 * hasta dónde llegan: un mes anterior a la ventana no es un mes sin gasto, es un mes que no se
 * cargó, y tratarlos igual hunde cualquier estadística en silencio.
 */
export const DASHBOARD_MOVEMENTS_WINDOW_DAYS = 90;

/**
 * Modo sin conexión (beta): con la copia local lista, los movimientos del inicio salen de ella. Incluyen lo que aún
 * no se envió y no esperan a la red. `null` = no hay copia lista (modo apagado o tabla sin descargar): servidor.
 */
async function localDashboardRowsOrNull(workspaceId: number, range: LocalDashboardRange): Promise<DashboardMovementRow[] | null> {
  if (!offlineRuntime.canReadLocal(workspaceId)) return null;
  const rows = await offlineRuntime.dashboardRows(workspaceId, range).catch(() => null);
  return rows?.map(toDashboardMovementRow) ?? null;
}

export function useDashboardMovementsQuery(
  workspaceId: number | null,
  // Obligatorio a proposito, aunque acepte undefined: forma parte de la queryKey, asi que un
  // llamador que lo omita hace que la query se ejecute bajo la clave del `null`. Que lo exija el
  // compilador es mas fiable que recordarlo.
  userScopeKey: string | null | undefined,
) {
  const localReady = useOfflineLocalReady(workspaceId);
  return useQuery({
    queryKey: ["dashboard-movements", userScopeKey ?? null, workspaceId],
    // Leyendo del teléfono no hay que esperar a la red (React Query pausa las consultas sin ella).
    networkMode: localReady ? "always" : "online",
    queryFn: async (): Promise<DashboardMovementRow[]> => {
      if (!workspaceId) return [];
      const since = new Date();
      since.setDate(since.getDate() - DASHBOARD_MOVEMENTS_WINDOW_DAYS);
      const local = await localDashboardRowsOrNull(workspaceId, { from: since.toISOString() });
      if (local) return local;
      if (!supabase) return [];
      const { data, error } = await supabase
        .from("movements")
        .select("id, movement_type, status, occurred_at, source_amount, destination_amount, source_account_id, destination_account_id, category_id, spend_type_id, counterparty_id, description")
        .eq("workspace_id", workspaceId)
        .gte("occurred_at", since.toISOString())
        .order("occurred_at", { ascending: false })
        .order("id", { ascending: false });
      if (error) throw new Error(error.message ?? "Error al cargar movimientos");
      return (data ?? []).map((row: any): DashboardMovementRow => ({
        id: row.id,
        movementType: row.movement_type,
        status: row.status,
        occurredAt: row.occurred_at,
        sourceAmount: toNum(row.source_amount),
        destinationAmount: toNum(row.destination_amount),
        sourceAccountId: row.source_account_id ?? null,
        destinationAccountId: row.destination_account_id ?? null,
        categoryId: row.category_id ?? null,
        spendTypeId: row.spend_type_id ?? null,
        counterpartyId: row.counterparty_id ?? null,
        description: typeof row.description === "string" ? row.description : "",
      }));
    },
    // `enabled` DEBE exigir userScopeKey porque forma parte de la queryKey. Sin esto había una
    // ventana en el arranque —workspace ya restaurado de AsyncStorage, profile.id todavía
    // undefined— en la que esto se ejecutaba con la clave ["...", null, wsId]: al llegar el id
    // la clave cambiaba y arrancaba OTRA query desde cero, duplicando el trabajo en el peor
    // momento, y la huérfana quedaba fetching sin datos reteniendo el overlay de arranque hasta
    // su válvula de 15 s (6 casos en app_error_logs, siempre con estas dos queries en pending).
    enabled: Boolean(workspaceId && userScopeKey),
    staleTime: STALE.short,
    retry: 1,
  });
}

/**
 * Movimientos del año seleccionado + año anterior (24 meses) para los widgets de
 * historial anual y comparación estacional del dashboard avanzado. La query base
 * de 90 días no alcanza para estas métricas.
 */
export function useDashboardYearMovementsQuery(
  workspaceId: number | null,
  year: number,
  // Obligatorio a proposito, aunque acepte undefined: forma parte de la queryKey, asi que un
  // llamador que lo omita hace que la query se ejecute bajo la clave del `null`. Que lo exija el
  // compilador es mas fiable que recordarlo.
  userScopeKey: string | null | undefined,
) {
  const localReady = useOfflineLocalReady(workspaceId);
  return useQuery({
    queryKey: ["dashboard-year-movements", userScopeKey ?? null, workspaceId, year],
    networkMode: localReady ? "always" : "online",
    queryFn: async (): Promise<DashboardMovementRow[]> => {
      if (!workspaceId) return [];
      const from = `${year - 1}-01-01T00:00:00.000Z`;
      const to = `${year + 1}-01-01T00:00:00.000Z`;
      const local = await localDashboardRowsOrNull(workspaceId, { from, until: to });
      if (local) return local;
      if (!supabase) return [];
      const { data, error } = await supabase
        .from("movements")
        .select("id, movement_type, status, occurred_at, source_amount, destination_amount, source_account_id, destination_account_id, category_id, spend_type_id, counterparty_id, description")
        .eq("workspace_id", workspaceId)
        .gte("occurred_at", from)
        .lt("occurred_at", to)
        .order("occurred_at", { ascending: false })
        .order("id", { ascending: false });
      if (error) throw new Error(error.message ?? "Error al cargar historial anual");
      return (data ?? []).map((row: any): DashboardMovementRow => ({
        id: row.id,
        movementType: row.movement_type,
        status: row.status,
        occurredAt: row.occurred_at,
        sourceAmount: toNum(row.source_amount),
        destinationAmount: toNum(row.destination_amount),
        sourceAccountId: row.source_account_id ?? null,
        destinationAccountId: row.destination_account_id ?? null,
        categoryId: row.category_id ?? null,
        spendTypeId: row.spend_type_id ?? null,
        counterpartyId: row.counterparty_id ?? null,
        description: typeof row.description === "string" ? row.description : "",
      }));
    },
    // userScopeKey va en la queryKey, así que enabled tiene que exigirlo: si no, se ejecuta con
    // la clave del `null` y al llegar el id arranca otra query desde cero. Ver el test de
    // convención query-key-enabled-consistency.
    enabled: Boolean(workspaceId && userScopeKey) && Number.isFinite(year),
    staleTime: STALE.long,
    retry: 1,
  });
}

/**
 * Meses TERMINADOS que mide la proyección para el gasto típico. El mismo número que usa el
 * asistente (`PROJECTION_HISTORY_MONTHS` en la edge function): si midieran ventanas distintas,
 * el dashboard y el chat darían gastos típicos distintos.
 */
export const PROJECTION_HISTORY_MONTHS = 6;

/** Primer día del mes que abre la ventana del historial de la proyección. */
export function projectionHistoryStart(now: Date = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth() - PROJECTION_HISTORY_MONTHS, 1);
}

/**
 * El historial con el que la proyección mide el gasto típico: seis meses terminados enteros.
 *
 * Existe aparte de la query base (90 días) porque con 90 días la mediana se medía sobre DOS
 * meses, y la mediana de dos es su promedio: no descartaba nada. Un julio con compras que no
 * se repiten subía el gasto típico a 9.500 al mes con un sueldo de 3.659.
 */
export function useProjectionHistoryQuery(
  workspaceId: number | null,
  // Obligatorio a propósito: forma parte de la queryKey (ver query-key-enabled-consistency).
  userScopeKey: string | null | undefined,
) {
  const from = projectionHistoryStart();
  const fromKey = `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, "0")}`;
  const localReady = useOfflineLocalReady(workspaceId);
  return useQuery({
    queryKey: ["projection-history", userScopeKey ?? null, workspaceId, fromKey],
    networkMode: localReady ? "always" : "online",
    queryFn: async (): Promise<DashboardMovementRow[]> => {
      if (!workspaceId) return [];
      const local = await localDashboardRowsOrNull(workspaceId, { from: from.toISOString() });
      if (local) return local;
      if (!supabase) return [];
      const { data, error } = await supabase
        .from("movements")
        .select("id, movement_type, status, occurred_at, source_amount, destination_amount, source_account_id, destination_account_id, category_id, spend_type_id, counterparty_id, description")
        .eq("workspace_id", workspaceId)
        .gte("occurred_at", from.toISOString())
        .order("occurred_at", { ascending: false })
        .order("id", { ascending: false });
      if (error) throw new Error(error.message ?? "Error al cargar el historial de la proyección");
      return (data ?? []).map((row: any): DashboardMovementRow => ({
        id: row.id,
        movementType: row.movement_type,
        status: row.status,
        occurredAt: row.occurred_at,
        sourceAmount: toNum(row.source_amount),
        destinationAmount: toNum(row.destination_amount),
        sourceAccountId: row.source_account_id ?? null,
        destinationAccountId: row.destination_account_id ?? null,
        categoryId: row.category_id ?? null,
        spendTypeId: row.spend_type_id ?? null,
        counterpartyId: row.counterparty_id ?? null,
        description: typeof row.description === "string" ? row.description : "",
      }));
    },
    enabled: Boolean(workspaceId && userScopeKey),
    staleTime: STALE.long,
    retry: 1,
  });
}

export function useDashboardAnalyticsQuery(
  workspaceId: number | null,
  // Obligatorio a proposito, aunque acepte undefined: forma parte de la queryKey, asi que un
  // llamador que lo omita hace que la query se ejecute bajo la clave del `null`. Que lo exija el
  // compilador es mas fiable que recordarlo.
  userScopeKey: string | null | undefined,
) {
  return useQuery({
    queryKey: ["dashboard-analytics", userScopeKey ?? null, workspaceId],
    meta: { uxBlocking: false },
    queryFn: async ({ client }): Promise<DashboardAnalyticsBundle> => {
      const fallback: DashboardAnalyticsBundle = {
        signals: [],
        learningFeedback: [],
        projectionSnapshot: null,
        available: false,
      };
      if (!supabase || !workspaceId || !userScopeKey) return fallback;

      const optional = optionalAnalytics(client, userScopeKey, workspaceId);
      const [signalsResult, feedbackResult, snapshotResult] = await Promise.all([
        optional("movement_analytics_signals", () => supabase!
          .from("movement_analytics_signals")
          .select("id, workspace_id, movement_id, normalized_description, merchant_guess, suggested_category_id, suggested_category_confidence, anomaly_score, signal_reasons, analytics_version, created_at, updated_at")
          .eq("workspace_id", workspaceId)
          .order("updated_at", { ascending: false })
          .limit(300)),
        supabase
          .from("movement_learning_feedback")
          .select("id, workspace_id, user_id, movement_id, feedback_kind, normalized_description, previous_category_id, accepted_category_id, confidence, source, metadata, created_at")
          .eq("workspace_id", workspaceId)
          .order("created_at", { ascending: false })
          .limit(300),
        optional("workspace_analytics_snapshots", () => supabase!
          .from("workspace_analytics_snapshots")
          .select("id, workspace_id, snapshot_kind, period_key, expected_balance, conservative_balance, optimistic_balance, committed_inflow, committed_outflow, variable_income_projection, variable_expense_projection, confidence, metadata, analytics_version, generated_at, updated_at")
          .eq("workspace_id", workspaceId)
          .eq("snapshot_kind", "month_projection")
          .order("period_key", { ascending: false })
          .limit(1)
          .maybeSingle()),
      ]);

      const missingSignals = signalsResult === null;
      const missingFeedback =
        feedbackResult.error && isMissingRelationError(feedbackResult.error, "movement_learning_feedback");
      const missingSnapshot = snapshotResult === null;

      if (signalsResult?.error) {
        throw new Error(signalsResult.error.message ?? "No se pudieron cargar las señales analíticas.");
      }
      if (feedbackResult.error && !missingFeedback) {
        throw new Error(feedbackResult.error.message ?? "No se pudo cargar el aprendizaje persistido.");
      }
      if (snapshotResult?.error) {
        throw new Error(snapshotResult.error.message ?? "No se pudo cargar la proyección persistida.");
      }

      const signals: MovementAnalyticsSignal[] = missingSignals
        ? []
        : (signalsResult.data ?? []).map((row: any) => ({
          id: Number(row.id),
          workspaceId: Number(row.workspace_id),
          movementId: Number(row.movement_id),
          normalizedDescription:
            typeof row.normalized_description === "string" ? row.normalized_description : null,
          merchantGuess: typeof row.merchant_guess === "string" ? row.merchant_guess : null,
          suggestedCategoryId:
            row.suggested_category_id == null ? null : Number(row.suggested_category_id),
          suggestedCategoryConfidence:
            row.suggested_category_confidence == null
              ? null
              : Number(row.suggested_category_confidence),
          anomalyScore: row.anomaly_score == null ? null : Number(row.anomaly_score),
          signalReasons: Array.isArray(row.signal_reasons)
            ? row.signal_reasons.map((item: unknown) => String(item))
            : [],
          analyticsVersion: String(row.analytics_version ?? "v1"),
          createdAt: String(row.created_at ?? ""),
          updatedAt: String(row.updated_at ?? ""),
        }));

      const learningFeedback: MovementLearningFeedback[] = missingFeedback
        ? []
        : (feedbackResult.data ?? []).map((row: any) => ({
          id: Number(row.id),
          workspaceId: Number(row.workspace_id),
          userId: typeof row.user_id === "string" ? row.user_id : null,
          movementId: Number(row.movement_id),
          feedbackKind: String(row.feedback_kind ?? ""),
          normalizedDescription:
            typeof row.normalized_description === "string" ? row.normalized_description : null,
          previousCategoryId:
            row.previous_category_id == null ? null : Number(row.previous_category_id),
          acceptedCategoryId:
            row.accepted_category_id == null ? null : Number(row.accepted_category_id),
          confidence: row.confidence == null ? null : Number(row.confidence),
          source: String(row.source ?? "dashboard"),
          metadata: row.metadata == null ? null : (row.metadata as JsonValue),
          createdAt: String(row.created_at ?? ""),
        }));

      const projectionSnapshot: WorkspaceAnalyticsSnapshot | null =
        missingSnapshot || !snapshotResult.data
          ? null
          : {
            id: Number(snapshotResult.data.id),
            workspaceId: Number(snapshotResult.data.workspace_id),
            snapshotKind: String(snapshotResult.data.snapshot_kind ?? ""),
            periodKey: String(snapshotResult.data.period_key ?? ""),
            expectedBalance:
              snapshotResult.data.expected_balance == null
                ? null
                : Number(snapshotResult.data.expected_balance),
            conservativeBalance:
              snapshotResult.data.conservative_balance == null
                ? null
                : Number(snapshotResult.data.conservative_balance),
            optimisticBalance:
              snapshotResult.data.optimistic_balance == null
                ? null
                : Number(snapshotResult.data.optimistic_balance),
            committedInflow:
              snapshotResult.data.committed_inflow == null
                ? null
                : Number(snapshotResult.data.committed_inflow),
            committedOutflow:
              snapshotResult.data.committed_outflow == null
                ? null
                : Number(snapshotResult.data.committed_outflow),
            variableIncomeProjection:
              snapshotResult.data.variable_income_projection == null
                ? null
                : Number(snapshotResult.data.variable_income_projection),
            variableExpenseProjection:
              snapshotResult.data.variable_expense_projection == null
                ? null
                : Number(snapshotResult.data.variable_expense_projection),
            confidence:
              snapshotResult.data.confidence == null
                ? null
                : Number(snapshotResult.data.confidence),
            metadata:
              snapshotResult.data.metadata == null
                ? null
                : (snapshotResult.data.metadata as JsonValue),
            analyticsVersion: String(snapshotResult.data.analytics_version ?? "v1"),
            generatedAt: String(snapshotResult.data.generated_at ?? ""),
            updatedAt: String(snapshotResult.data.updated_at ?? ""),
          };

      return {
        signals,
        learningFeedback,
        projectionSnapshot,
        available: !missingSignals || !missingFeedback || !missingSnapshot,
      };
    },
    // `enabled` DEBE exigir userScopeKey porque forma parte de la queryKey. Sin esto había una
    // ventana en el arranque —workspace ya restaurado de AsyncStorage, profile.id todavía
    // undefined— en la que esto se ejecutaba con la clave ["...", null, wsId]: al llegar el id
    // la clave cambiaba y arrancaba OTRA query desde cero, duplicando el trabajo en el peor
    // momento, y la huérfana quedaba fetching sin datos reteniendo el overlay de arranque hasta
    // su válvula de 15 s (6 casos en app_error_logs, siempre con estas dos queries en pending).
    enabled: Boolean(workspaceId && userScopeKey),
    staleTime: STALE.short,
    retry: 1,
  });
}

export type DashboardAiSummaryInput = {
  workspaceId: number;
  summary: Record<string, unknown>;
  tone: "managerial" | "personal";
};

export type DashboardAiSummaryResponse = {
  ok: boolean;
  reply: string;
  complexTerms?: Array<{
    term: string;
    explanation: string;
  }>;
  model?: string | null;
  tone?: string | null;
};

export function useDashboardAiSummaryMutation() {
  return useMutation({
    mutationKey: ["dashboard-ai-summary"],
    mutationFn: async (input: DashboardAiSummaryInput): Promise<DashboardAiSummaryResponse> => {
      if (!input.workspaceId) throw new Error("No se encontró el workspace activo.");
      if (!input.summary || typeof input.summary !== "object") {
        throw new Error("No hay resumen suficiente para enviar a la IA.");
      }
      if (input.tone !== "managerial" && input.tone !== "personal") {
        throw new Error("No se encontró el estilo de explicación.");
      }
      return invokeEdgeFunction<DashboardAiSummaryResponse>("dashboard-advanced-ai-summary", input);
    },
  });
}

export type DashboardAiPatternsInput = DashboardAiSummaryInput;
export type DashboardAiPatternsResponse = DashboardAiSummaryResponse;

export function useDashboardAiPatternsMutation() {
  return useMutation({
    mutationKey: ["dashboard-ai-patterns"],
    mutationFn: async (input: DashboardAiPatternsInput): Promise<DashboardAiPatternsResponse> => {
      if (!input.workspaceId) throw new Error("No se encontró el workspace activo.");
      if (!input.summary || typeof input.summary !== "object") {
        throw new Error("No hay patrones suficientes para enviar a la IA.");
      }
      if (input.tone !== "managerial" && input.tone !== "personal") {
        throw new Error("No se encontró el estilo de explicación.");
      }
      return invokeEdgeFunction<DashboardAiPatternsResponse>("dashboard-advanced-ai-patterns", input);
    },
  });
}

export type DashboardAiFlowInput = DashboardAiSummaryInput;
export type DashboardAiFlowResponse = DashboardAiSummaryResponse;

export function useDashboardAiFlowMutation() {
  return useMutation({
    mutationKey: ["dashboard-ai-flow"],
    mutationFn: async (input: DashboardAiFlowInput): Promise<DashboardAiFlowResponse> => {
      if (!input.workspaceId) throw new Error("No se encontró el workspace activo.");
      if (!input.summary || typeof input.summary !== "object") {
        throw new Error("No hay datos de flujo suficientes para enviar a la IA.");
      }
      if (input.tone !== "managerial" && input.tone !== "personal") {
        throw new Error("No se encontró el estilo de explicación.");
      }
      return invokeEdgeFunction<DashboardAiFlowResponse>("dashboard-advanced-ai-flow", input);
    },
  });
}

export type DashboardAiHistoryInput = DashboardAiSummaryInput;
export type DashboardAiHistoryResponse = DashboardAiSummaryResponse;

export function useDashboardAiHistoryMutation() {
  return useMutation({
    mutationKey: ["dashboard-ai-history"],
    mutationFn: async (input: DashboardAiHistoryInput): Promise<DashboardAiHistoryResponse> => {
      if (!input.workspaceId) throw new Error("No se encontró el workspace activo.");
      if (!input.summary || typeof input.summary !== "object") {
        throw new Error("No hay datos históricos suficientes para enviar a la IA.");
      }
      if (input.tone !== "managerial" && input.tone !== "personal") {
        throw new Error("No se encontró el estilo de explicación.");
      }
      return invokeEdgeFunction<DashboardAiHistoryResponse>("dashboard-advanced-ai-history", input);
    },
  });
}

export type DashboardAiHealthInput = DashboardAiSummaryInput;
export type DashboardAiHealthResponse = DashboardAiSummaryResponse;

export function useDashboardAiHealthMutation() {
  return useMutation({
    mutationKey: ["dashboard-ai-health"],
    mutationFn: async (input: DashboardAiHealthInput): Promise<DashboardAiHealthResponse> => {
      if (!input.workspaceId) throw new Error("No se encontró el workspace activo.");
      if (!input.summary || typeof input.summary !== "object") {
        throw new Error("No hay datos de salud suficientes para enviar a la IA.");
      }
      if (input.tone !== "managerial" && input.tone !== "personal") {
        throw new Error("No se encontró el estilo de explicación.");
      }
      return invokeEdgeFunction<DashboardAiHealthResponse>("dashboard-advanced-ai-health", input);
    },
  });
}

export type MovementCategoryAiSurface = "movement_form" | "notification_form" | "android_overlay";

export type MovementCategoryAiCategoryInput = {
  id: number;
  name: string;
  kind: "expense" | "income" | "both";
};

export type MovementCategoryAiLocalSuggestion = {
  categoryId: number | null;
  categoryName: string | null;
  confidence: number | null;
  reasons: string[];
} | null;

export type MovementCategoryAiRecommendation = {
  type: "existing_category" | "new_category" | "none";
  categoryId: number | null;
  categoryName: string | null;
  newCategoryName: string | null;
  confidence: number;
  reasons: string[];
};

export type MovementCategoryAiSuggestionInput = {
  workspaceId: number;
  surface: MovementCategoryAiSurface;
  movementType: "expense" | "income";
  amount?: number | null;
  currencyCode?: string | null;
  description: string;
  occurredAt?: string | null;
  categories: MovementCategoryAiCategoryInput[];
  localSuggestion?: MovementCategoryAiLocalSuggestion;
};

export type MovementCategoryAiSuggestionResponse = {
  ok: boolean;
  recommendation: MovementCategoryAiRecommendation | null;
  model?: string | null;
  error?: string | null;
};

export async function requestMovementCategoryAiSuggestion(
  input: MovementCategoryAiSuggestionInput,
): Promise<MovementCategoryAiSuggestionResponse> {
  if (!input.workspaceId) throw new Error("No se encontró el workspace activo.");
  if (!input.description.trim()) throw new Error("No hay descripción suficiente para sugerir categoría.");
  if (!input.categories.length) throw new Error("No hay categorías disponibles para sugerir.");
  return invokeEdgeFunction<MovementCategoryAiSuggestionResponse>("movement-category-ai-suggestion", input);
}

export function useMovementCategoryAiSuggestionMutation() {
  return useMutation({
    mutationKey: ["movement-category-ai-suggestion"],
    mutationFn: requestMovementCategoryAiSuggestion,
  });
}

export type MovementDescriptionCleanupSurface = "movement_form" | "notification_form" | "android_overlay";

export type MovementDescriptionCleanupInput = {
  workspaceId: number;
  surface: MovementDescriptionCleanupSurface;
  rawDescription: string;
  appLabel?: string | null;
  financialAppKey?: string | null;
  amount?: number | null;
  currencyCode?: string | null;
  localCleanup?: {
    cleanedDescription: string;
    confidence: number;
    reasons: string[];
  } | null;
};

export type MovementDescriptionCleanupResponse = {
  ok: boolean;
  cleanedDescription: string | null;
  confidence: number;
  reasons: string[];
  model?: string | null;
  error?: string | null;
};

export async function requestMovementDescriptionCleanup(
  input: MovementDescriptionCleanupInput,
): Promise<MovementDescriptionCleanupResponse> {
  if (!input.workspaceId) throw new Error("No se encontró el workspace activo.");
  if (!input.rawDescription.trim()) throw new Error("No hay descripción suficiente para limpiar.");
  return invokeEdgeFunction<MovementDescriptionCleanupResponse>("movement-description-ai-cleanup", input);
}

export function useMovementDescriptionCleanupMutation() {
  return useMutation({
    mutationKey: ["movement-description-cleanup"],
    mutationFn: requestMovementDescriptionCleanup,
  });
}

export type MovementCounterpartyAiSurface = "movement_form" | "notification_form" | "android_overlay";

export type MovementCounterpartyAiInput = {
  workspaceId: number;
  surface: MovementCounterpartyAiSurface;
  description: string;
  movementType: "expense" | "income";
  amount?: number | null;
  currencyCode?: string | null;
  counterparties: Array<{
    id: number;
    name: string;
    type: CounterpartySummary["type"];
  }>;
  localSuggestion?: {
    type: "existing_counterparty" | "new_counterparty" | "none";
    counterpartyId: number | null;
    counterpartyName: string | null;
    newCounterpartyName: string | null;
    counterpartyType?: CounterpartySummary["type"] | null;
    confidence: number;
    reasons: string[];
  } | null;
};

export type MovementCounterpartyAiRecommendation = {
  type: "existing_counterparty" | "new_counterparty" | "none";
  counterpartyId: number | null;
  counterpartyName: string | null;
  newCounterpartyName: string | null;
  counterpartyType: CounterpartySummary["type"];
  confidence: number;
  reasons: string[];
};

export type MovementCounterpartyAiResponse = {
  ok: boolean;
  recommendation: MovementCounterpartyAiRecommendation | null;
  model?: string | null;
  error?: string | null;
};

export async function requestMovementCounterpartyAiSuggestion(
  input: MovementCounterpartyAiInput,
): Promise<MovementCounterpartyAiResponse> {
  if (!input.workspaceId) throw new Error("No se encontró el workspace activo.");
  if (!input.description.trim()) throw new Error("No hay descripción suficiente para sugerir contraparte.");
  return invokeEdgeFunction<MovementCounterpartyAiResponse>("movement-counterparty-ai-suggestion", input);
}

export function useMovementCounterpartyAiSuggestionMutation() {
  return useMutation({
    mutationKey: ["movement-counterparty-ai-suggestion"],
    mutationFn: requestMovementCounterpartyAiSuggestion,
  });
}

export type MovementRecurringAiSurface = "movement_form" | "notification_form" | "android_overlay";
export type MovementRecurringAiFrequency = "weekly" | "biweekly" | "monthly" | "quarterly" | "yearly";

export type MovementRecurringAiRecommendation = {
  type: "subscription" | "recurring_income" | "none";
  name: string | null;
  frequency: MovementRecurringAiFrequency | null;
  intervalCount: number | null;
  confidence: number;
  reasons: string[];
};

export type MovementRecurringAiInput = {
  workspaceId: number;
  surface: MovementRecurringAiSurface;
  movementType: "expense" | "income";
  description: string;
  amount?: number | null;
  currencyCode?: string | null;
  occurredAt: string;
  category?: { id: number; name: string } | null;
  counterparty?: { id: number; name: string } | null;
  recentMovements: Array<{
    id: number;
    movementType: string;
    occurredAt: string;
    description: string;
    amount: number;
    currencyCode?: string | null;
    categoryId?: number | null;
    counterpartyId?: number | null;
  }>;
  subscriptions: Array<{
    id: number;
    name: string;
    amount: number;
    currencyCode: string;
    frequency: SubscriptionFrequency;
    intervalCount: number;
    vendorPartyId?: number | null;
    categoryId?: number | null;
  }>;
  recurringIncome: Array<{
    id: number;
    name: string;
    amount: number;
    currencyCode: string;
    frequency: RecurringIncomeFrequency;
    intervalCount: number;
    payerPartyId?: number | null;
    categoryId?: number | null;
  }>;
  localSuggestion?: MovementRecurringAiRecommendation | null;
};

export type MovementRecurringAiResponse = {
  ok: boolean;
  recommendation: MovementRecurringAiRecommendation | null;
  model?: string | null;
  error?: string | null;
};

export async function requestMovementRecurringAiSuggestion(
  input: MovementRecurringAiInput,
): Promise<MovementRecurringAiResponse> {
  if (!input.workspaceId) throw new Error("No se encontró el workspace activo.");
  if (!input.description.trim()) throw new Error("No hay descripción suficiente para detectar recurrentes.");
  return invokeEdgeFunction<MovementRecurringAiResponse>("movement-recurring-ai-suggestion", input);
}

export function useMovementRecurringAiSuggestionMutation() {
  return useMutation({
    mutationKey: ["movement-recurring-ai-suggestion"],
    mutationFn: requestMovementRecurringAiSuggestion,
  });
}

export type NotificationMovementAiClassificationInput = {
  workspaceId: number;
  packageName?: string | null;
  appLabel?: string | null;
  financialAppKey?: string | null;
  title?: string | null;
  text?: string | null;
  subText?: string | null;
  amountLabel?: string | null;
  movementType?: "expense" | "income" | "unknown" | string | null;
  localConfidence?: "high" | "medium" | "low" | string | null;
};

export type NotificationMovementAiClassificationResponse = {
  ok: boolean;
  classification: {
    isMovement: boolean;
    movementType: "expense" | "income" | "unknown";
    confidence: number;
    reason: string;
  } | null;
  model?: string | null;
  error?: string | null;
};

export async function requestNotificationMovementAiClassification(
  input: NotificationMovementAiClassificationInput,
): Promise<NotificationMovementAiClassificationResponse> {
  if (!input.workspaceId) throw new Error("No se encontró el workspace activo.");
  const text = [input.title, input.text, input.subText].filter(Boolean).join(" ").trim();
  if (!text) throw new Error("No hay texto suficiente para clasificar la notificación.");
  return invokeEdgeFunction<NotificationMovementAiClassificationResponse>("notification-movement-ai-classifier", input);
}

export type MovementRiskAiExplanationInput = {
  workspaceId: number;
  surface: "movement_form" | "notification_form" | "android_overlay";
  currentMovement: {
    movementType: string;
    occurredAt: string;
    description: string;
    amount: number;
    categoryName?: string | null;
    counterpartyName?: string | null;
    accountName?: string | null;
  };
  relatedMovements: Array<{
    id: number;
    movementType: string;
    occurredAt: string;
    description: string;
    amount: number;
    categoryName?: string | null;
    counterpartyName?: string | null;
    accountName?: string | null;
  }>;
  localRisk?: {
    kind: "duplicate" | "amount_anomaly";
    severity: "low" | "medium" | "high";
    confidence: number;
    title: string;
    explanation: string;
    reasons: string[];
    relatedMovementIds: number[];
  } | null;
};

export type MovementRiskAiExplanationResponse = {
  ok: boolean;
  explanation: {
    kind: "duplicate" | "amount_anomaly";
    severity: "low" | "medium" | "high";
    confidence: number;
    title: string;
    explanation: string;
    reasons: string[];
    relatedMovementIds: number[];
  } | null;
  model?: string | null;
  error?: string | null;
};

export async function requestMovementRiskAiExplanation(
  input: MovementRiskAiExplanationInput,
): Promise<MovementRiskAiExplanationResponse> {
  if (!input.workspaceId) throw new Error("No se encontró el workspace activo.");
  if (!input.currentMovement.description.trim()) throw new Error("No hay descripción suficiente para explicar el riesgo.");
  return invokeEdgeFunction<MovementRiskAiExplanationResponse>("movement-risk-ai-explanation", input);
}

export type MovementBudgetAiRecommendationInput = {
  workspaceId: number;
  surface: "movement_form" | "notification_form" | "android_overlay";
  movement: {
    movementType: string;
    occurredAt: string;
    description: string;
    amount: number;
    currencyCode: string;
    categoryName?: string | null;
    counterpartyName?: string | null;
    accountName?: string | null;
  };
  budgetImpact: {
    budgetId: number;
    budgetName: string;
    currencyCode: string;
    impactAmount: number;
    previousSpentAmount: number;
    projectedSpentAmount: number;
    limitAmount: number;
    previousUsedPercent: number;
    projectedUsedPercent: number;
    overAmount: number;
    severity: "low" | "medium" | "high";
    confidence: number;
    reasons: string[];
  };
};

export type MovementBudgetAiRecommendationResponse = {
  ok: boolean;
  recommendation: {
    budgetId: number;
    budgetName: string;
    severity: "low" | "medium" | "high";
    confidence: number;
    title: string;
    recommendation: string;
    reasons: string[];
  } | null;
  model?: string | null;
  error?: string | null;
};

export async function requestMovementBudgetAiRecommendation(
  input: MovementBudgetAiRecommendationInput,
): Promise<MovementBudgetAiRecommendationResponse> {
  if (!input.workspaceId) throw new Error("No se encontró el workspace activo.");
  return invokeEdgeFunction<MovementBudgetAiRecommendationResponse>("movement-budget-ai-recommendation", input);
}

export function usePersistDashboardAnalyticsMutation(workspaceId: number | null, userId: string | null | undefined) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ["persist-dashboard-analytics"],
    mutationFn: async (input: PersistDashboardAnalyticsInput) => {
      if (!supabase || !workspaceId || !userId) return { persisted: false };
      const optional = optionalAnalytics(client, userId, workspaceId);
      // Modo sin conexión: son estadísticas que el inicio recalcula solo; sin internet no se intentan (antes fallaban con
      // «Network request failed»), y las de movimientos que aún no salen del teléfono se omiten (el servidor no los
      // conoce todavía: la llave foránea las rechazaba). Se guardan en el siguiente cálculo, ya con el movimiento allá.
      if (!offlineRuntime.getState().online) return { persisted: false };
      const unsent = new Set(await offlineRuntime.pendingRowIds(workspaceId, "movements").catch(() => [] as number[]));
      const signals = input.signals.filter((signal) => !unsent.has(signal.movementId));
      const nowIso = new Date().toISOString();

      let saved = 0;
      if (signals.length > 0) {
        const payload = signals.map((signal) => ({
          workspace_id: workspaceId,
          movement_id: signal.movementId,
          normalized_description: signal.normalizedDescription ?? null,
          merchant_guess: signal.merchantGuess ?? null,
          suggested_category_id: signal.suggestedCategoryId ?? null,
          suggested_category_confidence: signal.suggestedCategoryConfidence ?? null,
          anomaly_score: signal.anomalyScore ?? null,
          signal_reasons: signal.signalReasons ?? [],
          analytics_version: signal.analyticsVersion ?? "v1",
          updated_at: nowIso,
        }));

        const result = await optional("movement_analytics_signals", () => supabase!
          .from("movement_analytics_signals")
          .upsert(payload, { onConflict: "workspace_id,movement_id" }));
        if (result?.error) {
          throw new Error(result.error.message ?? "No se pudieron persistir las señales analíticas.");
        }
        if (result) saved += signals.length;
      }

      if (input.snapshot) {
        const payload = {
          workspace_id: workspaceId,
          snapshot_kind: input.snapshot.snapshotKind,
          period_key: input.snapshot.periodKey,
          expected_balance: input.snapshot.expectedBalance ?? null,
          conservative_balance: input.snapshot.conservativeBalance ?? null,
          optimistic_balance: input.snapshot.optimisticBalance ?? null,
          committed_inflow: input.snapshot.committedInflow ?? null,
          committed_outflow: input.snapshot.committedOutflow ?? null,
          variable_income_projection: input.snapshot.variableIncomeProjection ?? null,
          variable_expense_projection: input.snapshot.variableExpenseProjection ?? null,
          confidence: input.snapshot.confidence ?? null,
          metadata: input.snapshot.metadata ?? {},
          analytics_version: input.snapshot.analyticsVersion ?? "v1",
          generated_at: nowIso,
          updated_at: nowIso,
        };

        const result = await optional("workspace_analytics_snapshots", () => supabase!
          .from("workspace_analytics_snapshots")
          .upsert(payload, { onConflict: "workspace_id,snapshot_kind,period_key" }));
        if (result?.error) {
          throw new Error(result.error.message ?? "No se pudo persistir el snapshot analítico.");
        }
        if (result) saved += 1;
      }

      const requested = input.signals.length + (input.snapshot ? 1 : 0);
      return { persisted: requested > 0 && saved === requested };
    },
  });
}

export function usePersistLearningFeedbackMutation(
  workspaceId: number | null,
  userId?: string | null,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ["persist-learning-feedback"],
    mutationFn: async (input: PersistLearningFeedbackInput) => {
      if (!supabase || !workspaceId) return { persisted: false };
      // Modo sin conexión: el aprendizaje apunta al movimiento en el servidor. Si se guardó en el teléfono y aún no sale,
      // se espera en segundo plano a que salga (aunque sea cuando vuelva el internet); antes se intentaba de inmediato y
      // fallaba (sin red, o por la llave foránea), y el aprendizaje de esa categoría se perdía.
      if (!(await whenSent(offlineRuntime, workspaceId, "movements", input.movementId))) return { persisted: false };
      const payload = {
        workspace_id: workspaceId,
        user_id: userId ?? null,
        movement_id: input.movementId,
        feedback_kind: input.feedbackKind,
        normalized_description: input.normalizedDescription ?? null,
        previous_category_id: input.previousCategoryId ?? null,
        accepted_category_id: input.acceptedCategoryId ?? null,
        confidence: input.confidence ?? null,
        source: input.source ?? "dashboard",
        metadata: input.metadata ?? {},
      };

      const { error } = await supabase
        .from("movement_learning_feedback")
        .insert(payload);

      if (error && !isMissingRelationError(error, "movement_learning_feedback")) {
        throw new Error(error.message ?? "No se pudo persistir el aprendizaje.");
      }

      return { persisted: !error };
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["dashboard-analytics"] });
    },
  });
}

// ─── Movement mutations ───────────────────────────────────────────────────────

import type { MovementFormInput } from "../../features/movements/lib/movement-input-types";
import {
  confirmIdempotentWrite,
  isAmbiguousTransportError,
  shouldConfirmIdempotentWrite,
} from "../../lib/idempotency";
export type { MovementFormInput };

const MOVEMENT_RECORD_COLUMNS =
  "id, workspace_id, movement_type, status, occurred_at, description, notes, source_account_id, source_amount, destination_account_id, destination_amount, fx_rate, category_id, spend_type_id, counterparty_id, obligation_id, subscription_id, metadata";

export async function createMovement(
  workspaceId: number,
  input: MovementFormInput,
): Promise<MovementRecord> {
  if (!supabase) throw new Error("Supabase no está configurado.");

  const dedupeKey = input.dedupeKey ?? null;
  const payload: Record<string, unknown> = {
    workspace_id: workspaceId,
    movement_type: input.movementType,
    status: input.status,
    occurred_at: input.occurredAt,
    description: input.description,
    notes: input.notes ?? null,
    source_account_id: input.sourceAccountId,
    source_amount: input.sourceAmount,
    destination_account_id: input.destinationAccountId,
    destination_amount: input.destinationAmount,
    fx_rate: input.fxRate ?? null,
    category_id: input.categoryId ?? null,
    spend_type_id: input.spendTypeId ?? null,
    counterparty_id: input.counterpartyId ?? null,
    obligation_id: input.obligationId ?? null,
    subscription_id: input.subscriptionId ?? null,
    metadata: input.metadata ?? {},
    client_dedupe_key: dedupeKey,
  };

  let { data, error } = await supabase
    .from("movements")
    .insert(payload)
    .select(MOVEMENT_RECORD_COLUMNS)
    .single();

  // Idempotencia: un 23505 confirma que este intento ya existía. Un timeout/error de
  // transporte es ambiguo: el servidor pudo confirmar el POST y perderse solo la
  // respuesta. En ambos casos consultamos la MISMA key antes de mostrar un fallo;
  // nunca repetimos automáticamente writes sin key ni errores SQL o de validación.
  // (El rechazo por sesión a medio renovar sí se repite una vez, con la clave delante y el
  // token ya renovado: ver retryOnceIfSessionStale en useCreateMovementMutation.)
  const shouldFindExisting = Boolean(
    error && dedupeKey && (
      (error as { code?: string }).code === "23505" ||
      shouldConfirmIdempotentWrite(dedupeKey, error)
    ),
  );
  if (error && dedupeKey && shouldFindExisting) {
    // La confirmación se lanzaba UNA vez y justo después del abort, o sea en el mismo instante
    // de red que acaba de fallar: se atascaba igual, y como su propio error se ignoraba, el
    // código seguía de largo y mostraba "no pudimos confirmar" aunque el movimiento existiera.
    // Medido el 2026-08-15: dos create-movement abortados, ambos precedidos por otra escritura
    // abortada segundos antes — el atasco dura unos segundos y luego se despeja.
    //
    // Se reintenta con espera creciente. El usuario ya está esperando; unos segundos más son
    // mucho mejores que un error falso que le empuje a registrar el movimiento dos veces.
    //
    // Y NO se rinde cuando el SELECT responde limpio sin fila: ausencia de fila no es prueba
    // de fracaso, es "todavía no". El porqué está en confirmIdempotentWrite.
    const confirmed = await confirmIdempotentWrite(() =>
      supabase!
        .from("movements")
        .select(MOVEMENT_RECORD_COLUMNS)
        .eq("workspace_id", workspaceId)
        .eq("client_dedupe_key", dedupeKey)
        .maybeSingle(),
    );
    if (confirmed) {
      data = confirmed as typeof data;
      error = null;
    }
  }

  if (error) throw new Error(formatSupabaseError(error) || "Error al guardar el movimiento");
  // Todas las vías que crean movimientos (formulario, pagos de obligación,
  // apertura, confirmación de ingreso recurrente, registro desde sugerencia)
  // pasan por aquí: la huella de dedupe nativo se registra una sola vez.
  recordManualMovementFingerprint(workspaceId, input);
  const row = data as any;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    movementType: row.movement_type,
    status: row.status,
    description: row.description,
    notes: row.notes,
    category: "",
    categoryId: row.category_id,
    counterparty: "",
    counterpartyId: row.counterparty_id,
    occurredAt: row.occurred_at,
    sourceAccountId: row.source_account_id,
    sourceAccountName: null,
    sourceAmount: toNum(row.source_amount),
    destinationAccountId: row.destination_account_id,
    destinationAccountName: null,
    destinationAmount: toNum(row.destination_amount),
    fxRate: toNum(row.fx_rate),
    obligationId: row.obligation_id,
    subscriptionId: row.subscription_id,
    metadata: row.metadata,
  };
}

/**
 * Escribe la huella (monto en formato del extractor nativo) de un movimiento
 * creado en la app para que el listener de detección suprima el aviso tardío
 * del banco/correo de esa misma operación (ventana 2h en Kotlin). Cubre gasto,
 * ingreso, transferencia y pagos de obligación/suscripción: toma el primer
 * monto disponible (source, si no destination). Best-effort: sin cuenta/moneda
 * soportada o en APKs sin el método nativo, no hace nada. Usa el queryClient
 * singleton para resolver la moneda desde el snapshot cacheado (sin query extra).
 */
export function recordManualMovementFingerprint(
  workspaceId: number | null,
  input: Pick<
    MovementFormInput,
    "sourceAmount" | "destinationAmount" | "sourceAccountId" | "destinationAccountId"
  >,
) {
  const useSource = input.sourceAmount != null && input.sourceAmount > 0;
  const amount = useSource ? input.sourceAmount : input.destinationAmount;
  if (!amount || amount <= 0) return;
  const accountId = useSource ? input.sourceAccountId : input.destinationAccountId;
  const snapshot = workspaceId
    ? queryClient.getQueryData<WorkspaceSnapshot>(["workspace-snapshot", workspaceId])
    : undefined;
  const currency = snapshot?.accounts.find((account) => account.id === accountId)?.currencyCode ?? "PEN";
  // El extractor nativo solo emite "S/ x.xx" y "USD x.xx" (canonicalAmountKey compara
  // moneda+valor): otras monedas no se detectan, así que no hay nada que suprimir.
  const prefix = currency === "PEN" ? "S/" : currency === "USD" ? "USD" : null;
  if (!prefix) return;
  void notificationDetection.recordManualMovementRegistered(`${prefix} ${amount.toFixed(2)}`);
}

/** Altas que se guardaron en la base local (el saldo del cache ya las incluye). */
const savedLocally = new WeakSet<object>();

export function useCreateMovementMutation(workspaceId: number | null) {
  const queryClient = useQueryClient();
  const localReady = useOfflineLocalReady(workspaceId);
  return useMutation({
    // Con la base local lista guardar no espera a la red; sin esto React Query pausa la mutación
    // cuando no hay conexión y el guardado local nunca llegaría a ejecutarse.
    networkMode: localReady ? "always" : "online",
    // Key global: permite a la lista de movimientos mostrar "Guardando movimiento…"
    // (useIsMutating) mientras un create sigue en vuelo, incluso si el usuario ya
    // cerró el formulario — antes no había señal y lo registraba de nuevo a mano.
    mutationKey: ["create-movement"],
    // Techo de punta a punta: sin él, una espera de turno dentro de supabase-js deja el botón
    // girando para siempre. Ver SAVE_CEILING_MS.
    mutationFn: async (input: MovementFormInput) => {
      // Motor offline (beta): se guarda en el teléfono al instante y se sincroniza solo. Si no está
      // listo, o se agotó el bloque de IDs reservados, sigue el camino de siempre.
      if (workspaceId) {
        const local = await offlineRuntime.createMovement(workspaceId, input);
        if (local) {
          recordManualMovementFingerprint(workspaceId, input);
          savedLocally.add(local);
          return local;
        }
      }
      return withTimeout(
        /* Guardar en el primer minuto tras abrir la app caia por RLS con el token a medio
           renovar, y el formulario le pedia al usuario que volviera a tocar Guardar. Se repite
           solo, una vez, y SOLO con clave de dedupe: si el rechazo llegara con la fila ya
           escrita, el segundo intento la recupera por la clave en vez de duplicarla. */
        input.dedupeKey
          ? retryOnceIfSessionStale(
              () => createMovement(workspaceId!, input),
              () => recoverSession({ force: true }),
              (message) => logWarn("mutation", `create-movement rehecho tras renovar sesion | ${message}`),
            )
          : createMovement(workspaceId!, input),
        SAVE_CEILING_MS,
        "guardar movimiento",
      );
    },
    onSuccess: (_data) => {
      // Primero el parche quirúrgico del cache: saldo y listas cambian en este
      // frame; el refetch de abajo confirma/corrige en segundo plano.
      // Guardado en local: el saldo ya viene exacto de la base del teléfono; solo se parchean las listas.
      if (workspaceId) patchSnapshotWithCreatedMovement(queryClient, workspaceId, _data, { balances: !savedLocally.has(_data) });
      void queryClient.invalidateQueries({ queryKey: ["detection-learning"] });
      // El trigger concilia también registros manuales, sin metadatos de detección.
      void queryClient.invalidateQueries({ queryKey: ["pending-detected-movements"] });
      void queryClient.invalidateQueries({ queryKey: ["detected-movement-suggestion"] });
      void queryClient.invalidateQueries({ queryKey: ["notifications"] });
      // Invalidación INMEDIATA (no diferida por InteractionManager): tras guardar un movimiento,
      // la lista y los saldos deben reflejarlo al instante. runBackgroundQueryRefresh difería el
      // refetch hasta terminar interacciones/animaciones, dejando la UI desactualizada hasta un
      // pull-to-refresh manual. Disparamos el refetch ya y sin bloquear el cierre del sheet.
      void queryClient.invalidateQueries({ queryKey: ["movements"] });
      // Fase 3: refetch selectivo — solo los dominios que un movimiento afecta
      // (saldos exactos, presupuestos, analíticas de categoría) en vez del
      // snapshot completo. staleTime cubre la re-sincronización total perezosa.
      if (workspaceId) {
        scheduleCoalescedTask(
          queryClient,
          `movement-snapshot:${workspaceId}`,
          () => refreshSnapshotDomains(
            queryClient,
            workspaceId,
            ["accounts", "budgets", "categoryMovements", "subscriptionMovements", "counterpartyMovements"],
          ),
        );
      } else {
        void queryClient.invalidateQueries({ queryKey: ["workspace-snapshot"] });
      }
    },
  });
}

// --- Accounts ---
// Movido a ./accounts.ts. Se re-exporta para preservar imports existentes.

export {
  type AccountFormInput,
  type AccountMovementAnalytics,
  useCreateAccountMutation,
  useUpdateAccountMutation,
  useArchiveAccountMutation,
  useDeleteAccountMutation,
  ACCOUNT_ANALYTICS_LIMIT,
  useAccountAnalyticsQuery,
} from "./accounts";

// --- Budgets ---
// Movido a ./budgets.ts. Se re-exporta para preservar imports existentes.

export {
  type BudgetFormInput,
  type BudgetUpdateInput,
  useCreateBudgetMutation,
  useUpdateBudgetMutation,
  useDeleteBudgetMutation,
} from "./budgets";

// ─── Movement mutations (update / void) ──────────────────────────────────────

import type { MovementUpdateInput } from "../../features/movements/lib/movement-input-types";
export type { MovementUpdateInput };

export function useUpdateMovementMutation(workspaceId: number | null) {
  const queryClient = useQueryClient();
  const localReady = useOfflineLocalReady(workspaceId);
  return useMutation({
    mutationKey: ["update-movement"],
    networkMode: localReady ? "always" : "online",
    // Mismo techo que al crear: ver SAVE_CEILING_MS.
    /* Editar manda el registro entero, así que repetirlo deja lo mismo que hacerlo una vez:
       el rechazo por sesión a medio renovar se reintenta sin necesidad de clave. */
    mutationFn: async ({ id, input }: { id: number; input: MovementUpdateInput }) => {
      if (workspaceId && (await offlineRuntime.updateMovement(workspaceId, id, input))) return;
      return withTimeout(
      retryOnceIfSessionStale(async () => {
      if (!supabase || !workspaceId) throw new Error("Workspace no disponible.");
      const payload: Record<string, unknown> = {};
      // Sin esto, corregir un gasto que en realidad era un ingreso cambiaba las cuentas y los
      // montos pero dejaba el tipo viejo.
      if (input.movementType !== undefined) payload.movement_type = input.movementType;
      if (input.description !== undefined) payload.description = input.description;
      if (input.notes !== undefined) payload.notes = input.notes;
      if (input.categoryId !== undefined) payload.category_id = input.categoryId;
      if (input.spendTypeId !== undefined) payload.spend_type_id = input.spendTypeId;
      if (input.counterpartyId !== undefined) payload.counterparty_id = input.counterpartyId;
      if (input.occurredAt !== undefined) payload.occurred_at = input.occurredAt;
      if (input.status !== undefined) payload.status = input.status;
      if (input.sourceAmount !== undefined) payload.source_amount = input.sourceAmount;
      if (input.destinationAmount !== undefined) payload.destination_amount = input.destinationAmount;
      if (input.fxRate !== undefined) payload.fx_rate = input.fxRate;
      if (input.sourceAccountId !== undefined) payload.source_account_id = input.sourceAccountId;
      if (input.destinationAccountId !== undefined) payload.destination_account_id = input.destinationAccountId;
      if (input.metadata !== undefined) payload.metadata = input.metadata;
      const { error } = await supabase
        .from("movements")
        .update(payload)
        .eq("id", id)
        .eq("workspace_id", workspaceId);
      if (error) throw new Error(error.message ?? "Error de base de datos");
      },
      () => recoverSession({ force: true }),
      (message) => logWarn("mutation", `update-movement rehecho tras renovar sesion | ${message}`),
    ),
      SAVE_CEILING_MS,
      "actualizar movimiento",
    );
    },
    onMutate: async ({ id, input }) => {
      await queryClient.cancelQueries({ queryKey: ["movement", id] });
      const previous = queryClient.getQueryData(["movement", id]);
      queryClient.setQueryData(["movement", id], (old: Record<string, unknown> | undefined) => {
        if (!old) return old;
        return {
          ...old,
          ...(input.description !== undefined && { description: input.description }),
          ...(input.notes !== undefined && { notes: input.notes }),
          ...(input.categoryId !== undefined && { categoryId: input.categoryId }),
          ...(input.spendTypeId !== undefined && { spendTypeId: input.spendTypeId }),
          ...(input.counterpartyId !== undefined && { counterpartyId: input.counterpartyId }),
          ...(input.occurredAt !== undefined && { occurredAt: input.occurredAt }),
          ...(input.status !== undefined && { status: input.status }),
          ...(input.sourceAmount !== undefined && { sourceAmount: input.sourceAmount }),
          ...(input.destinationAmount !== undefined && { destinationAmount: input.destinationAmount }),
          ...(input.fxRate !== undefined && { fxRate: input.fxRate }),
          ...(input.sourceAccountId !== undefined && { sourceAccountId: input.sourceAccountId }),
          ...(input.destinationAccountId !== undefined && { destinationAccountId: input.destinationAccountId }),
        };
      });
      return { previous };
    },
    onError: (err, { id }, context) => {
      // Un abort/timeout NO prueba que el update fallara: el servidor pudo aplicarlo y perderse
      // solo la respuesta. Revertir ahí le muestra al usuario sus datos VIEJOS junto a un error,
      // con el cambio ya guardado — reportado el 2026-08-13 ("me dio error pero sí actualizó",
      // registrado como update-movement/AbortError a las 20:24). En ese caso no se adivina: se
      // vuelve a preguntar al servidor y gana lo que él diga.
      if (isAmbiguousTransportError(err)) {
        void queryClient.invalidateQueries({ queryKey: ["movement", id] });
        void queryClient.invalidateQueries({ queryKey: ["movements"] });
        void queryClient.invalidateQueries({ queryKey: ["workspace-snapshot"] });
        return;
      }
      // Error con código (RLS, validación, constraint): consta que no se guardó, se revierte.
      if (context?.previous !== undefined) {
        queryClient.setQueryData(["movement", id], context.previous);
      }
    },
    onSuccess: (_data, { id }) => {
      void queryClient.invalidateQueries({ queryKey: ["detection-learning"] });
      // Invalidación inmediata (no diferida por InteractionManager): la lista y los saldos deben
      // reflejar la edición al instante, igual que en create. El onMutate optimista ya pintó el
      // detalle, así que esto reconcilia lista/snapshot sin parpadeo.
      void queryClient.invalidateQueries({ queryKey: ["movements"] });
      void queryClient.invalidateQueries({ queryKey: ["workspace-snapshot"] });
      void queryClient.invalidateQueries({ queryKey: ["movement", id] });
      void queryClient.invalidateQueries({ queryKey: ["pending-detected-movements"] });
      void queryClient.invalidateQueries({ queryKey: ["detected-movement-suggestion"] });
      void queryClient.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
}

export function useVoidMovementMutation(workspaceId: number | null) {
  const queryClient = useQueryClient();
  const localReady = useOfflineLocalReady(workspaceId);
  return useMutation({
    mutationKey: ["void-movement"],
    networkMode: localReady ? "always" : "online",
    mutationFn: async (id: number) => {
      if (workspaceId && (await offlineRuntime.voidMovement(workspaceId, id))) return;
      if (!supabase || !workspaceId) throw new Error("Workspace no disponible.");
      const { error } = await supabase
        .from("movements")
        .update({ status: "voided" })
        .eq("id", id)
        .eq("workspace_id", workspaceId);
      if (error) throw new Error(error.message ?? "Error de base de datos");
    },
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: ["movement", id] });
      const previous = queryClient.getQueryData(["movement", id]);
      queryClient.setQueryData(["movement", id], (old: Record<string, unknown> | undefined) => {
        if (!old) return old;
        return { ...old, status: "voided" };
      });
      return { previous };
    },
    onError: (_err, id, context) => {
      if (context?.previous !== undefined) {
        queryClient.setQueryData(["movement", id], context.previous);
      }
    },
    onSuccess: (_data, id) => {
      void queryClient.invalidateQueries({ queryKey: ["detection-learning"] });
      void queryClient.invalidateQueries({ queryKey: ["movements"] });
      void queryClient.invalidateQueries({ queryKey: ["workspace-snapshot"] });
      void queryClient.invalidateQueries({ queryKey: ["movement", id] });
    },
  });
}

// ─── Movement delete mutation ─────────────────────────────────────────────────

export function useDeleteMovementMutation(workspaceId: number | null) {
  const queryClient = useQueryClient();
  const localReady = useOfflineLocalReady(workspaceId);
  return useMutation({
    mutationKey: ["delete-movement"],
    networkMode: localReady ? "always" : "online",
    mutationFn: async (id: number) => {
      if (workspaceId && (await offlineRuntime.deleteMovement(workspaceId, id))) return;
      if (!supabase || !workspaceId) throw new Error("Workspace no disponible.");
      const { error } = await supabase
        .from("movements")
        .delete()
        .eq("id", id)
        .eq("workspace_id", workspaceId);
      if (error) throw new Error(error.message ?? "Error de base de datos");
    },
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: ["movements"] });
      const previousPages = queryClient.getQueriesData<{ pages: { data: { id: number }[] }[] }>({ queryKey: ["movements"] });
      /* Bajo ["movements"] no solo cuelga la lista paginada: tambien el total del filtro
         (["movements","summary",…]), que no tiene `pages`. Ver dropMovementFromPages. */
      queryClient.setQueriesData<unknown>(
        { queryKey: ["movements"] },
        (old: unknown) => dropMovementFromPages(old, id),
      );
      return { previousPages };
    },
    onError: (_err, _id, context) => {
      for (const [key, value] of (context?.previousPages ?? [])) {
        queryClient.setQueryData(key, value);
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["detection-learning"] });
      void queryClient.invalidateQueries({ queryKey: ["movements"] });
      void queryClient.invalidateQueries({ queryKey: ["workspace-snapshot"] });
    },
  });
}

// ─── Obligation mutations ─────────────────────────────────────────────────────

export async function markNotificationReadByEntity(
  userId: string | null | undefined,
  kind: string,
  entityType: string,
  entityId: number,
) {
  if (!supabase || !userId) return;
  await supabase
    .from("notifications")
    .update({ status: "read", read_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("kind", kind)
    .eq("related_entity_type", entityType)
    .eq("related_entity_id", entityId);
}

export type NotificationRefreshInput = {
  user_id: string;
  channel: "in_app";
  status: "pending" | "sent" | "read" | "failed";
  kind: string;
  title: string;
  body: string;
  scheduled_for: string;
  related_entity_type: string;
  related_entity_id: number;
  payload?: JsonValue | null;
};

export type ViewerEventLinkRow = {
  id: number;
  movement_id: number | null;
  linked_by_user_id: string | null;
  account_id: number | null;
  viewer_workspace_id: number | null;
};

export type OwnerMovementLookupRow = {
  id: number;
  movement_type: MovementType;
  source_amount: NumericLike;
  destination_amount: NumericLike;
  description: string | null;
  metadata: JsonValue | null;
};

export async function createOrRefreshNotificationRow(row: NotificationRefreshInput) {
  if (!supabase) throw new Error("Supabase no disponible.");

  const { data: existing, error: findErr } = await supabase
    .from("notifications")
    .select("id")
    .eq("user_id", row.user_id)
    .eq("kind", row.kind)
    .eq("related_entity_type", row.related_entity_type)
    .eq("related_entity_id", row.related_entity_id)
    .order("id", { ascending: false });
  if (findErr) {
    throw new Error(findErr.message ?? "Error al comprobar la notificación");
  }

  if ((existing?.length ?? 0) > 0) {
    const { error: updateErr } = await supabase
      .from("notifications")
      .update({
        channel: row.channel,
        status: row.status,
        title: row.title,
        body: row.body,
        scheduled_for: row.scheduled_for,
        payload: row.payload ?? null,
        read_at: row.status === "read" ? row.scheduled_for : null,
      })
      .eq("user_id", row.user_id)
      .eq("kind", row.kind)
      .eq("related_entity_type", row.related_entity_type)
      .eq("related_entity_id", row.related_entity_id);
    if (updateErr) {
      throw new Error(updateErr.message ?? "Error al actualizar la notificación");
    }
    return;
  }

  const { error: insertErr } = await supabase
    .from("notifications")
    .insert({
      ...row,
      payload: row.payload ?? null,
    });
  if (insertErr) {
    throw new Error(insertErr.message ?? "Error al crear la notificación");
  }
}

export function formatNotificationCurrency(amount: number | null | undefined, currencyCode: string | null | undefined) {
  if (amount == null) return "";
  const normalizedCode = currencyCode?.trim().toUpperCase();
  if (!normalizedCode) return ` de ${amount}`;
  try {
    return ` de ${new Intl.NumberFormat("es-PE", {
      style: "currency",
      currency: normalizedCode,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount)}`;
  } catch {
    return ` de ${normalizedCode} ${amount.toFixed(2)}`;
  }
}

// --- Subscriptions + Recurring Income ---
// Movido a ./subscriptions-recurring-income.ts. Se re-exporta para preservar imports existentes.
// useConfirmRecurringIncomeArrivalMutation se queda aquí porque depende de createMovement (interno).

export {
  type SubscriptionFormInput,
  type RecurringIncomeFormInput,
  useCreateRecurringIncomeMutation,
  useUpdateRecurringIncomeMutation,
  useDeleteRecurringIncomeMutation,
  useRecurringIncomeOccurrencesQuery,
  useCreateSubscriptionMutation,
  useUpdateSubscriptionMutation,
  useDeleteSubscriptionMutation,
} from "./subscriptions-recurring-income";

export function useConfirmRecurringIncomeArrivalMutation(workspaceId: number | null) {
  const queryClient = useQueryClient();
  const offline = useOfflineFlag();
  return useMutation({
    networkMode: offline.enabled ? "always" : undefined,
    mutationKey: ["confirm-recurring-income-arrival"],
    mutationFn: async (input: {
      recurringIncomeId: number;
      recurringIncomeName: string;
      expectedDate: string;
      actualDate: string;
      amount: number;
      accountId: number;
      currentAccountId?: number | null;
      categoryId?: number | null;
      payerPartyId?: number | null;
      description?: string | null;
      currencyCode: string;
      frequency: RecurringIncomeFrequency;
      intervalCount: number;
      currentBaseAmount: number;
      newBaseAmount?: number | null;
      baseChangeKind?: "bonus" | "discount" | null;
      notes?: string | null;
      movementId?: number | null;
    }) => {
      if (!supabase || !workspaceId) throw new Error("Workspace no disponible.");
      // Modo sin conexión (beta): movimiento + historial de llegadas + próxima fecha viajan como un solo grupo.
      const arrival = buildIncomeArrival(input);
      const local = await offlineRuntime.confirmArrival(workspaceId, {
        recurringIncomeId: input.recurringIncomeId,
        movementFields: arrival.movementFields,
        occurrenceFields: arrival.occurrenceFields,
        recurringIncomePatch: arrival.recurringIncomePatch,
      });
      if (local) {
        return { nextExpectedDate: arrival.nextExpectedDate, movementId: local.movementId, updatedBaseAmount: arrival.updatedBaseAmount };
      }
      offlineRuntime.assertCompoundOnline();
      const actual = input.actualDate.trim();
      const expected = input.expectedDate.trim();
      if (!actual) throw new Error("La fecha real de llegada es obligatoria.");
      if (!input.accountId) throw new Error("Debes elegir una cuenta destino para crear el movimiento.");
      const nextExpectedDate = computeNextRecurringDate(expected, input.frequency, input.intervalCount);
      const status = actual <= expected ? "on_time" : "late";
      const normalizedNotes = input.notes?.trim() || null;
      const requestedBaseAmount = input.newBaseAmount != null ? Number(input.newBaseAmount) : null;
      const shouldUpdateBaseAmount =
        requestedBaseAmount != null &&
        Number.isFinite(requestedBaseAmount) &&
        requestedBaseAmount > 0 &&
        Math.abs(requestedBaseAmount - input.currentBaseAmount) > 0.000001;

      /* Decía "Bonificación permanente" o "Descuento permanente" — el motivo, que el usuario
         nunca dio: solo dijo que de ahora en adelante llega esto. El motivo, si importa, lo
         escribe él en la nota. Aquí se cuenta lo que de verdad cambió. */
      const baseChangeSummary = shouldUpdateBaseAmount
        ? `El monto esperado de las próximas llegadas pasa de ${formatAmountWithCurrency(input.currentBaseAmount, input.currencyCode)} a ${formatAmountWithCurrency(requestedBaseAmount!, input.currencyCode)}.`
        : null;

      const movementNotes = joinNotes(
        normalizedNotes,
        baseChangeSummary,
      );
      const movement = await createMovement(workspaceId, {
        movementType: "income",
        status: "posted",
        occurredAt: dateStrToISO(actual),
        description: input.description?.trim() || input.recurringIncomeName.trim(),
        notes: movementNotes,
        sourceAccountId: null,
        sourceAmount: null,
        destinationAccountId: input.accountId,
        destinationAmount: input.amount,
        categoryId: input.categoryId ?? null,
        counterpartyId: input.payerPartyId ?? null,
        metadata: {
          recurring_income_id: input.recurringIncomeId,
          recurring_income_expected_date: expected,
          recurring_income_actual_date: actual,
          recurring_income_confirmed_arrival: true,
          recurring_income_base_change_kind: input.baseChangeKind ?? null,
          recurring_income_base_amount_before: input.currentBaseAmount,
          recurring_income_base_amount_after: shouldUpdateBaseAmount ? requestedBaseAmount : null,
        },
      });

      const { error: occError } = await supabase
        .from("recurring_income_occurrences")
        .insert({
          workspace_id: workspaceId,
          recurring_income_id: input.recurringIncomeId,
          expected_date: expected,
          actual_date: actual,
          amount: input.amount,
          currency_code: input.currencyCode,
          movement_id: movement.id,
          status,
          notes: movementNotes,
        });
      if (occError) throw new Error(occError.message ?? "Error al registrar llegada");

      const recurringIncomePatch: Record<string, unknown> = {
        next_expected_date: nextExpectedDate,
      };
      if (shouldUpdateBaseAmount) recurringIncomePatch.amount = requestedBaseAmount;
      if (!input.currentAccountId && input.accountId) recurringIncomePatch.account_id = input.accountId;

      const { error: updateError } = await supabase
        .from("recurring_income")
        .update(recurringIncomePatch)
        .eq("id", input.recurringIncomeId)
        .eq("workspace_id", workspaceId);
      if (updateError) throw new Error(updateError.message ?? "Error al actualizar proxima llegada");

      return {
        nextExpectedDate,
        movementId: movement.id,
        updatedBaseAmount: shouldUpdateBaseAmount ? requestedBaseAmount : null,
      };
    },
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ["workspace-snapshot"] });
      void queryClient.invalidateQueries({ queryKey: ["movements"] });
      void queryClient.invalidateQueries({
        queryKey: ["recurring-income-occurrences", workspaceId ?? null, variables.recurringIncomeId],
      });
    },
  });
}

// --- Categories + Counterparties ---
// Movido a ./categories-counterparties.ts. Se re-exporta para preservar imports existentes.

export {
  type CategoryFormInput,
  useCreateCategoryMutation,
  useUpdateCategoryMutation,
  useToggleCategoryMutation,
  useDeleteCategoryMutation,
  type CounterpartyFormInput,
  useCreateCounterpartyMutation,
  useUpdateCounterpartyMutation,
  useToggleCounterpartyPinMutation,
  useDeleteCounterpartyMutation,
} from "./categories-counterparties";

// --- Notifications ---
// Movido a ./notifications.ts. Se re-exporta para preservar imports existentes.

export {
  useNotificationsQuery,
  type NotificationCounts,
  useNotificationCountsQuery,
  type NotificationPreferenceSummary,
  useNotificationPreferencesQuery,
  useUpdateNotificationPreferencesMutation,
  useMarkNotificationReadMutation,
  useMarkAllNotificationsReadMutation,
  useMarkNotificationUnreadMutation,
  useMarkAllNotificationsUnreadMutation,
  useMarkNotificationsReadMutation,
  useMarkNotificationsUnreadMutation,
  useDeleteNotificationMutation,
  useDeleteNotificationsMutation,
} from "./notifications";

// ─── Edge Function helper ─────────────────────────────────────────────────────

/**
 * Sesión lista para llamar a una edge function: renueva el token si vence pronto o es de otro
 * proyecto y lo valida contra Supabase. La comparten `invokeEdgeFunction` y las llamadas que
 * necesitan su propio `fetch` (el asistente en vivo), para que ambas renueven igual.
 */
async function resolveEdgeFunctionSession(name: string, body: Record<string, unknown>) {
  if (!supabase) throw new Error("Supabase no está configurado.");
  let accessToken: string | null = null;
  let activeSession: Awaited<ReturnType<typeof supabase.auth.getSession>>["data"]["session"] | null = null;
  const configuredProjectRef = extractSupabaseProjectRef(supabaseUrl);
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) {
    logEdgeFunctionDebug(name, {
      stage: "get-session-error",
      error: sessionError.message ?? String(sessionError),
    });
    throw new Error(sessionError.message ?? "No se pudo validar tu sesión.");
  }
  activeSession = sessionData.session ?? null;
  accessToken = activeSession?.access_token ?? null;

  const currentExp =
    Number(activeSession?.expires_at ?? decodeJwtPayload(accessToken)?.exp ?? 0) || 0;
  const shouldRefreshSoon = currentExp > 0 && currentExp <= Math.floor(Date.now() / 1000) + 60;
  const initialTokenPayload = decodeJwtPayload(accessToken);
  const initialTokenProjectRef = extractJwtProjectRef(initialTokenPayload);
  const shouldRefreshForProjectMismatch =
    Boolean(configuredProjectRef && initialTokenProjectRef && configuredProjectRef !== initialTokenProjectRef);

  if (accessToken && (shouldRefreshSoon || shouldRefreshForProjectMismatch)) {
    if (shouldRefreshForProjectMismatch) {
      logEdgeFunctionDebug(name, {
        stage: "token-project-mismatch-before-refresh",
        configuredProjectRef,
        tokenProjectRef: initialTokenProjectRef,
        tokenIssuer:
          typeof initialTokenPayload?.iss === "string" ? initialTokenPayload.iss : null,
        userId: activeSession?.user?.id ?? null,
      });
    }
    const { data: refreshedData, error: refreshError } = await supabase.auth.refreshSession();
    if (refreshError) {
      logEdgeFunctionDebug(name, {
        stage: "refresh-session-before-invoke-error",
        error: refreshError.message ?? String(refreshError),
        userId: activeSession?.user?.id ?? null,
        expiresAt: activeSession?.expires_at ?? null,
      });
      throw new Error(refreshError.message ?? "Tu sesión expiró. Vuelve a iniciar sesión.");
    }
    activeSession = refreshedData.session ?? activeSession;
    accessToken = activeSession?.access_token ?? accessToken;
  }

  if (!accessToken) {
    logEdgeFunctionDebug(name, {
      stage: "missing-token-before-refresh",
      userId: activeSession?.user?.id ?? null,
      expiresAt: activeSession?.expires_at ?? null,
      bodyKeys: Object.keys(body),
    });
    const { data: refreshedData, error: refreshError } = await supabase.auth.refreshSession();
    if (refreshError) {
      logEdgeFunctionDebug(name, {
        stage: "refresh-session-error",
        error: refreshError.message ?? String(refreshError),
        userId: activeSession?.user?.id ?? null,
        expiresAt: activeSession?.expires_at ?? null,
      });
      throw new Error(refreshError.message ?? "Tu sesión expiró. Vuelve a iniciar sesión.");
    }
    activeSession = refreshedData.session ?? null;
    accessToken = activeSession?.access_token ?? null;
  }

  if (!accessToken) {
    logEdgeFunctionDebug(name, {
      stage: "missing-token-after-refresh",
      userId: activeSession?.user?.id ?? null,
      expiresAt: activeSession?.expires_at ?? null,
      bodyKeys: Object.keys(body),
    });
    throw new Error("Tu sesión expiró. Vuelve a iniciar sesión.");
  }

  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error("Falta configurar Supabase en esta app.");
  }

  let tokenPayload = decodeJwtPayload(accessToken);
  let tokenProjectRef = extractJwtProjectRef(tokenPayload);
  if (configuredProjectRef && tokenProjectRef && configuredProjectRef !== tokenProjectRef) {
    logEdgeFunctionDebug(name, {
      stage: "token-project-mismatch-after-refresh",
      configuredProjectRef,
      tokenProjectRef,
      tokenIssuer: typeof tokenPayload?.iss === "string" ? tokenPayload.iss : null,
      userId: activeSession?.user?.id ?? null,
      expiresAt: activeSession?.expires_at ?? null,
    });
    await clearLocalSessionSilently();
    throw new Error(
      "La sesión guardada pertenece a otro proyecto de Supabase. Cierra sesión e ingresa otra vez.",
    );
  }

  const validateCurrentAuth = async (stage: string) => {
    const { data: authData, error: authError } = await supabase!.auth.getUser();
    logEdgeFunctionDebug(name, {
      stage,
      authError: authError?.message ?? null,
      authUserId: authData.user?.id ?? null,
      sessionUserId: activeSession?.user?.id ?? null,
      configuredProjectRef,
      tokenProjectRef,
      tokenIssuer: typeof tokenPayload?.iss === "string" ? tokenPayload.iss : null,
      expiresAt: activeSession?.expires_at ?? null,
    });
    return { authData, authError };
  };

  let { authData, authError } = await validateCurrentAuth("validate-user-before-invoke");
  if (authError || !authData.user) {
    const { data: refreshedData, error: refreshError } = await supabase.auth.refreshSession();
    if (refreshError) {
      logEdgeFunctionDebug(name, {
        stage: "refresh-session-after-get-user-error",
        error: refreshError.message ?? String(refreshError),
        userId: activeSession?.user?.id ?? null,
        configuredProjectRef,
        tokenProjectRef,
      });
      throw new Error(refreshError.message ?? authError?.message ?? "Tu sesión expiró. Vuelve a iniciar sesión.");
    }
    activeSession = refreshedData.session ?? activeSession;
    accessToken = activeSession?.access_token ?? accessToken;
    tokenPayload = decodeJwtPayload(accessToken);
    tokenProjectRef = extractJwtProjectRef(tokenPayload);

    if (configuredProjectRef && tokenProjectRef && configuredProjectRef !== tokenProjectRef) {
      logEdgeFunctionDebug(name, {
        stage: "token-project-mismatch-after-get-user-refresh",
        configuredProjectRef,
        tokenProjectRef,
        tokenIssuer: typeof tokenPayload?.iss === "string" ? tokenPayload.iss : null,
        userId: activeSession?.user?.id ?? null,
      });
      await clearLocalSessionSilently();
      throw new Error(
        "La sesión guardada pertenece a otro proyecto de Supabase. Cierra sesión e ingresa otra vez.",
      );
    }

    ({ authData, authError } = await validateCurrentAuth("validate-user-after-refresh"));
    if (authError || !authData.user) {
      if ((authError?.message ?? "").toLowerCase().includes("invalid jwt")) {
        await clearLocalSessionSilently();
      }
      throw new Error(authError?.message ?? "Tu sesión expiró. Vuelve a iniciar sesión.");
    }
  }

  if (activeSession?.user?.id && authData.user?.id && activeSession.user.id !== authData.user.id) {
    logEdgeFunctionDebug(name, {
      stage: "session-user-mismatch",
      sessionUserId: activeSession.user.id,
      authUserId: authData.user.id,
      configuredProjectRef,
      tokenProjectRef,
    });
  }

  const { data: latestSessionData } = await supabase.auth.getSession();
  activeSession = latestSessionData.session ?? activeSession;
  accessToken = activeSession?.access_token ?? accessToken;
  tokenPayload = decodeJwtPayload(accessToken);
  tokenProjectRef = extractJwtProjectRef(tokenPayload);

  if (!accessToken) throw new Error("Tu sesión expiró. Vuelve a iniciar sesión.");
  return { activeSession, accessToken, tokenPayload, tokenProjectRef, configuredProjectRef };
}

/** URL y cabeceras para llamar a una edge function con `fetch` propio. */
export async function prepareEdgeFunctionRequest(name: string, body: Record<string, unknown>) {
  const { accessToken } = await resolveEdgeFunctionSession(name, body);
  if (!supabaseUrl || !supabaseAnonKey) throw new Error("Falta configurar Supabase en esta app.");
  return {
    endpoint: `${supabaseUrl.replace(/\/+$/, "")}/functions/v1/${name}`,
    headers: {
      "Content-Type": "application/json",
      apikey: supabaseAnonKey,
      Authorization: `Bearer ${accessToken}`,
    },
  };
}

export async function invokeEdgeFunction<T>(name: string, body: Record<string, unknown>): Promise<T> {
  if (!supabase) throw new Error("Supabase no está configurado.");
  const session = await resolveEdgeFunctionSession(name, body);
  let { activeSession, accessToken, tokenPayload, tokenProjectRef } = session;
  const { configuredProjectRef } = session;
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error("Falta configurar Supabase en esta app.");
  }

  const endpoint = `${supabaseUrl.replace(/\/+$/, "")}/functions/v1/${name}`;
  const fetchEdgeResponse = async (token: string) => {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timeoutMs = resolveAiEdgeTimeoutMs(name);
    const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      return await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: supabaseAnonKey,
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        signal: controller?.signal,
      });
    } catch (error) {
      const message =
        error instanceof Error && error.name === "AbortError"
          ? "La solicitud tardó demasiado. Intenta de nuevo."
          : "No pudimos conectarnos al servidor. Revisa tu internet e intenta de nuevo.";
      logEdgeFunctionDebug(name, {
        stage: "network-error",
        message,
        rawError: error instanceof Error ? error.message : String(error),
        userId: activeSession?.user?.id ?? null,
        expiresAt: activeSession?.expires_at ?? null,
        configuredProjectRef,
        tokenProjectRef,
        tokenIssuer: typeof tokenPayload?.iss === "string" ? tokenPayload.iss : null,
        invitedEmail: typeof body.invitedEmail === "string" ? body.invitedEmail : null,
        workspaceId: typeof body.workspaceId === "number" ? body.workspaceId : body.workspaceId ?? null,
        obligationId: typeof body.obligationId === "number" ? body.obligationId : body.obligationId ?? null,
        appUrl: typeof body.appUrl === "string" ? body.appUrl : body.appUrl ?? null,
      });
      throw new Error(message);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  };

  let response = await fetchEdgeResponse(accessToken);

  if (!response.ok) {
    let message = await readEdgeFunctionErrorMessage(name, undefined, response);
    const shouldRetryWithFreshSession =
      response.status === 401 &&
      isEdgeFunctionAuthSessionError(message);

    if (shouldRetryWithFreshSession) {
      logEdgeFunctionDebug(name, {
        stage: "invoke-error-retrying-after-session-refresh",
        message,
        responseStatus: response.status ?? null,
        userId: activeSession?.user?.id ?? null,
        expiresAt: activeSession?.expires_at ?? null,
        configuredProjectRef,
        tokenProjectRef,
        tokenIssuer: typeof tokenPayload?.iss === "string" ? tokenPayload.iss : null,
        invitedEmail: typeof body.invitedEmail === "string" ? body.invitedEmail : null,
        workspaceId: typeof body.workspaceId === "number" ? body.workspaceId : body.workspaceId ?? null,
        obligationId: typeof body.obligationId === "number" ? body.obligationId : body.obligationId ?? null,
        appUrl: typeof body.appUrl === "string" ? body.appUrl : body.appUrl ?? null,
      });

      const { data: refreshedData, error: refreshError } = await supabase.auth.refreshSession();
      if (!refreshError && refreshedData.session?.access_token) {
        activeSession = refreshedData.session;
        accessToken = refreshedData.session.access_token;
        tokenPayload = decodeJwtPayload(accessToken);
        tokenProjectRef = extractJwtProjectRef(tokenPayload);

        if (configuredProjectRef && tokenProjectRef && configuredProjectRef !== tokenProjectRef) {
          logEdgeFunctionDebug(name, {
            stage: "token-project-mismatch-after-invoke-refresh",
            configuredProjectRef,
            tokenProjectRef,
            tokenIssuer: typeof tokenPayload?.iss === "string" ? tokenPayload.iss : null,
            userId: activeSession?.user?.id ?? null,
          });
          await clearLocalSessionSilently();
          throw new Error(
            "La sesión guardada pertenece a otro proyecto de Supabase. Cierra sesión e ingresa otra vez.",
          );
        }

        response = await fetchEdgeResponse(accessToken);
        if (response.ok) {
          const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
          if (!contentType.includes("application/json")) {
            return {} as T;
          }
          return (await response.json()) as T;
        }

        message = await readEdgeFunctionErrorMessage(name, undefined, response);
      } else {
        logEdgeFunctionDebug(name, {
          stage: "refresh-session-before-retry-error",
          error: refreshError?.message ?? null,
          userId: activeSession?.user?.id ?? null,
          configuredProjectRef,
          tokenProjectRef,
        });
      }
    }

    /**
     * La función no existe en el proyecto: no está desplegada.
     *
     * El cuerpo que devuelve la plataforma es `{"code":"NOT_FOUND","message":"Requested function
     * was not found"}`, y `humanizeError` lo convertía en "No se encontró el recurso solicitado"
     * —porque contiene "not found"—, que suena a que el usuario tocó algo que ya no existe. Eso
     * es exactamente lo contrario de lo que pasa, y mando dos horas a buscar el bug en la
     * obligación en vez de en el despliegue (incidente 2026-09-01: `unlink-obligation-share`
     * llevaba desplegado cero días mientras la app ya la llamaba).
     */
    if (response.status === 404 && /requested function was not found/i.test(message)) {
      logEdgeFunctionDebug(name, {
        stage: "function-not-deployed",
        message,
        responseStatus: response.status ?? null,
        userId: activeSession?.user?.id ?? null,
      });
      throw new Error(
        `Esta función del servidor todavía no está publicada (${name}). No es un problema de tus datos.`,
      );
    }

    if (response.status === 401 && isEdgeFunctionAuthSessionError(message)) {
      logEdgeFunctionDebug(name, {
        stage: "invoke-auth-session-error",
        message,
        responseStatus: response.status ?? null,
        userId: activeSession?.user?.id ?? null,
        expiresAt: activeSession?.expires_at ?? null,
        configuredProjectRef,
        tokenProjectRef,
        tokenIssuer: typeof tokenPayload?.iss === "string" ? tokenPayload.iss : null,
      });
      await clearLocalSessionSilently();
      throw new Error("Tu sesión expiró. Cierra sesión e ingresa nuevamente.");
    }

    const shouldRetryViaClient =
      response.status === 401 &&
      message.toLowerCase().includes("invalid jwt");

    if (shouldRetryViaClient) {
      const { data: clientData, error: clientError } = await supabase.functions.invoke<T>(name, {
        body,
      });

      if (!clientError) {
        logEdgeFunctionDebug(name, {
          stage: "client-invoke-success",
          userId: activeSession?.user?.id ?? null,
          expiresAt: activeSession?.expires_at ?? null,
          configuredProjectRef,
          tokenProjectRef,
          tokenIssuer: typeof tokenPayload?.iss === "string" ? tokenPayload.iss : null,
          invitedEmail: typeof body.invitedEmail === "string" ? body.invitedEmail : null,
          workspaceId: typeof body.workspaceId === "number" ? body.workspaceId : body.workspaceId ?? null,
          obligationId: typeof body.obligationId === "number" ? body.obligationId : body.obligationId ?? null,
          appUrl: typeof body.appUrl === "string" ? body.appUrl : body.appUrl ?? null,
        });
        return clientData as T;
      }

      logEdgeFunctionDebug(name, {
        stage: "client-invoke-error",
        message: clientError.message ?? String(clientError),
        userId: activeSession?.user?.id ?? null,
        expiresAt: activeSession?.expires_at ?? null,
        configuredProjectRef,
        tokenProjectRef,
        tokenIssuer: typeof tokenPayload?.iss === "string" ? tokenPayload.iss : null,
        invitedEmail: typeof body.invitedEmail === "string" ? body.invitedEmail : null,
        workspaceId: typeof body.workspaceId === "number" ? body.workspaceId : body.workspaceId ?? null,
        obligationId: typeof body.obligationId === "number" ? body.obligationId : body.obligationId ?? null,
        appUrl: typeof body.appUrl === "string" ? body.appUrl : body.appUrl ?? null,
      });
    }

    logEdgeFunctionDebug(name, {
      stage: "invoke-error",
      message,
      responseStatus: response.status ?? null,
      contentType: response.headers.get("content-type") ?? null,
      relayError: response.headers.get("x-relay-error") ?? null,
      userId: activeSession?.user?.id ?? null,
      expiresAt: activeSession?.expires_at ?? null,
      configuredProjectRef,
      tokenProjectRef,
      tokenIssuer: typeof tokenPayload?.iss === "string" ? tokenPayload.iss : null,
      invitedEmail: typeof body.invitedEmail === "string" ? body.invitedEmail : null,
      workspaceId: typeof body.workspaceId === "number" ? body.workspaceId : body.workspaceId ?? null,
      obligationId: typeof body.obligationId === "number" ? body.obligationId : body.obligationId ?? null,
      appUrl: typeof body.appUrl === "string" ? body.appUrl : body.appUrl ?? null,
    });
    throw new Error(message);
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json")) {
    return {} as T;
  }
  return (await response.json()) as T;
}

// ─── Workspace creation ───────────────────────────────────────────────────────

export type CreateSharedWorkspaceInput = {
  name: string;
  description?: string | null;
  baseCurrencyCode?: string | null;
};

export function useCreateSharedWorkspaceMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ["create-shared-workspace"],
    mutationFn: async (input: CreateSharedWorkspaceInput) => {
      const response = await invokeEdgeFunction<{ ok: boolean; error?: string; workspace?: Workspace }>(
        "create-shared-workspace",
        { name: input.name, description: input.description ?? null, baseCurrencyCode: input.baseCurrencyCode ?? null },
      );
      if (!response.ok || !response.workspace) {
        throw new Error(response.error ?? "No se pudo crear el workspace.");
      }
      return response.workspace;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["workspace-snapshot"] });
    },
  });
}

// ─── Workspace invitation ─────────────────────────────────────────────────────

export type WorkspaceInvitationInput = {
  workspaceId: number;
  invitedEmail: string;
  role: Exclude<WorkspaceRole, "owner">;
  note?: string | null;
};

export type WorkspaceInvitationResult = {
  invitationId?: number | null;
  status?: WorkspaceInvitationStatus | null;
  role: Exclude<WorkspaceRole, "owner">;
  inviteUrl?: string | null;
  emailSent: boolean;
  invitedEmail: string;
  invitedDisplayName?: string | null;
  alreadyMember: boolean;
};

export function useCreateWorkspaceInvitationMutation(workspaceId?: number | null) {
  const queryClient = useQueryClient();
  const appUrl = buildHostedAppUrl();
  return useMutation({
    mutationKey: ["create-workspace-invitation"],
    mutationFn: async (input: WorkspaceInvitationInput) => {
      const response = await invokeEdgeFunction<{
        ok: boolean; error?: string;
        invitationId?: number; status?: string; role?: string;
        inviteUrl?: string; emailSent?: boolean;
        invitedEmail?: string; invitedDisplayName?: string;
        alreadyMember?: boolean;
      }>(
        "create-workspace-invitation",
        {
          workspaceId: input.workspaceId,
          invitedEmail: input.invitedEmail,
          role: input.role,
          note: input.note ?? null,
          appUrl,
        },
      );
      if (!response.ok || !response.invitedEmail) {
        throw new Error(response.error ?? "No se pudo enviar la invitación.");
      }
      return {
        invitationId: response.invitationId ?? null,
        status: (response.status ?? null) as WorkspaceInvitationStatus | null,
        role: (response.role ?? input.role) as Exclude<WorkspaceRole, "owner">,
        inviteUrl: response.inviteUrl ?? null,
        emailSent: Boolean(response.emailSent),
        invitedEmail: response.invitedEmail,
        invitedDisplayName: response.invitedDisplayName ?? null,
        alreadyMember: Boolean(response.alreadyMember),
      } satisfies WorkspaceInvitationResult;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["workspace-snapshot"] });
    },
  });
}

// ─── Obligation active share (pending / accepted) ───────────────────────────────

/** Todas las filas pending/accepted del workspace (p. ej. lista de tarjetas + badges). */
// ─── Obligaciones compartidas contigo (RPC list_shared_obligations) ──────────

/** Normaliza fila share snake_case si la edge devolvió camelCase. */
/** Combina obligaciones del workspace activo con las compartidas contigo (sin duplicar por id). */
/** Eventos de una obligación (útil cuando el resumen compartido no trae `events` completos). */
/** Invitaciones pendientes donde el usuario actual es el invitado (correo o user id). */
// ─── Obligation share invite ──────────────────────────────────────────────────

// ─── Exchange Rates CRUD ──────────────────────────────────────────────────────────────────────
// Movido a ./exchange-rates.ts. Se re-exporta para preservar imports existentes.

export {
  type ExchangeRateRecord,
  useExchangeRatesQuery,
  useCreateExchangeRateMutation,
  useUpdateExchangeRateMutation,
  useSyncExchangeRatePairMutation,
  useDeleteExchangeRateMutation,
  useToggleExchangeRatePinMutation,
} from "./exchange-rates";

// ─── Obligation Payment Requests ──────────────────────────────────────────────

/** Todas las solicitudes pendientes del workspace (para mostrar badges en la lista). */
/** Solicitudes enviadas por el viewer para una obligación (vista del shared viewer). */
/** Solicitudes de pago pendientes para una obligación (vista del owner). */
/** Shared viewer envía una solicitud de pago/cobro al owner. */
/** Owner acepta la solicitud → crea evento + movimiento del owner + movimiento del viewer → actualiza status. */
/** Owner rechaza la solicitud. */
// ─── Obligation Event Viewer Links ────────────────────────────────────────────

/** Links ya creados por el viewer para esta obligación (qué eventos ya vinculó a sus cuentas). */
export function mapRecurringIncome(
  row: RecurringIncomeRow,
  categoryMap: Map<number, string>,
  counterpartyMap: Map<number, string>,
  accountMap: Map<number, string>,
  frequencyLabels: Record<SubscriptionFrequency, string>,
  baseCurrency: string,
  exchangeRates: ExchangeRateSummary[],
): RecurringIncomeSummary {
  const amount = toNum(row.amount);
  const amountInBaseCurrency = convertAmountToWorkspaceBase(
    amount,
    row.currency_code,
    baseCurrency,
    exchangeRates,
  );
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    payerPartyId: row.payer_party_id,
    payer: row.payer_party_id ? (counterpartyMap.get(row.payer_party_id) ?? "") : "",
    accountId: row.account_id,
    accountName: row.account_id ? (accountMap.get(row.account_id) ?? null) : null,
    categoryId: row.category_id,
    categoryName: row.category_id ? (categoryMap.get(row.category_id) ?? null) : null,
    status: row.status,
    amount,
    amountInBaseCurrency,
    currencyCode: row.currency_code,
    frequency: row.frequency,
    frequencyLabel: subscriptionFrequencyListLabel(row.interval_count, row.frequency, frequencyLabels),
    intervalCount: row.interval_count,
    dayOfMonth: row.day_of_month,
    dayOfWeek: row.day_of_week,
    startDate: row.start_date,
    nextExpectedDate: row.next_expected_date,
    // El desglose del sueldo. `amount` sigue siendo el neto y el que manda.
    grossAmount: row.gross_amount == null ? null : Number(row.gross_amount),
    deductions: Array.isArray(row.deductions) ? row.deductions : [],
    scheduledChanges: parseScheduledChanges(row.scheduled_changes),
    endDate: row.end_date,
    remindDaysBefore: row.remind_days_before,
    description: row.description,
    notes: row.notes,
    isPinned: row.is_pinned ?? false,
  };
}

/**
 * Shared viewer asocia un evento de pago a una de sus cuentas.
 * Crea un movimiento en el workspace del viewer y registra el link.
 */
