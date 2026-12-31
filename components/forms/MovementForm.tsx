import { OfflineNotice } from "../ui/OfflineNotice";
import { FormFeedbackProvider, FormSubmitBar } from "../ui/FormFeedback";
import { requiredField, positiveAmountField, optionalNumberField, dateField } from "../../lib/form-field-rules";
import { useEffect, useMemo, useRef, useState } from "react";
import type { TextInput } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import { ScrollView, StyleSheet, Text, View } from "react-native";

import { useUiStore } from "../../store/ui-store";
import { useWorkspace } from "../../lib/workspace-context";
import { humanizeError } from "../../lib/errors";
import { isAuthLikeError } from "../../lib/auth-error";
import { todayPeru, dateTimeStrToISO, isoToDateStr, isoToTimeStr, nowTimePeru } from "../../lib/date";
import { useWorkspaceSnapshotQuery, useCreateMovementMutation, useDeleteMovementMutation, useUpdateMovementMutation, useCreateCategoryMutation, useCreateCounterpartyMutation, useCreateRecurringIncomeMutation, useDashboardAnalyticsQuery, usePersistLearningFeedbackMutation, useCreateSubscriptionMutation, useUserEntitlementQuery } from "../../services/queries/workspace-data";
import { useMovementAttachmentsQuery } from "../../services/queries/movements";
import { useMovementPatternsQuery } from "../../services/queries/movement-patterns";
import { buildPatternMaps, suggestCategoryFromDescription, suggestCategoryFromCounterparty, suggestCounterpartyFromCategory } from "../../lib/movement-patterns";
import { useAuth } from "../../lib/auth-context";
import { useSpendTypesQuery } from "../../services/queries/spend-types";
import { useToast } from "../../hooks/useToast";
import { useHaptics } from "../../hooks/useHaptics";

import { SplitCategoriesSheet } from "../../features/movements/components/form/SplitCategoriesSheet";
import { DateTimeSheet } from "../ui/DateTimeSheet";
import { useMovementDescriptionCleanup } from "../../hooks/useMovementDescriptionCleanup";
import { useMovementCounterpartyAiSuggestion } from "../../hooks/useMovementCounterpartyAiSuggestion";
import type { CounterpartySuggestionResult } from "../../lib/movement-counterparty-suggestions";
import { useMovementRecurringAiSuggestion } from "../../hooks/useMovementRecurringAiSuggestion";

import { useMovementBudgetImpact } from "../../hooks/useMovementBudgetImpact";
import { recurringFrequencyToSubscriptionFields, type MovementRecurringHistoryItem, type MovementRecurringSuggestionResult } from "../../lib/movement-recurring-suggestions";

import { BottomSheet, type BottomSheetEntranceAnimation } from "../ui/BottomSheet";
import { Button } from "../ui/Button";
import { FormOptionRow } from "../ui/FormOptionRow";
import { SearchableSelectSheet } from "../ui/SearchableSelectSheet";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { type Attachment } from "../domain/AttachmentPicker";

import { normalizeAnalyticsText } from "../../services/analytics/movement-features";
import { sortByName } from "../../lib/sort-locale";
import { isAmbiguousTransportError, newClientDedupeKey } from "../../lib/idempotency";
import { parsePositiveAmountInput } from "../../lib/amount-parsing";
import { patternMovementAmount } from "../../features/movements/lib/pattern-heuristics";

import { COLORS, FONT_FAMILY, FONT_SIZE, RADIUS, SPACING, SURFACE } from "../../constants/theme";
import type { MovementType, MovementRecord } from "../../types/domain";
import { useMovementCreationController } from "../../features/movements/hooks/useMovementCreationController";
import { useTransferFxController } from "../../features/movements/hooks/useTransferFxController";
import { useBalanceImpactPreview } from "../../features/movements/hooks/useBalanceImpactPreview";
import { hasSplitGroup, splitLineDescription, splitLineMetadata, validateSplit, type SplitLine } from "../../features/movements/lib/split-movement";
import { useMovementFormSuggestions } from "../../features/movements/hooks/useMovementFormSuggestions";
import { useMovementAttachmentSync } from "../../features/movements/hooks/useMovementAttachmentSync";
import { buildMovementCreateInput, buildMovementUpdateInput } from "../../features/movements/lib/movement-save-contract";
import { describeSavedMovement } from "../../features/movements/lib/describeSavedMovement";
import { availableSourceBalance } from "../../features/movements/lib/available-balance";
import { formatCurrency } from "../../lib/format-currency";
import { useFrequentTransferPairQuery } from "../../services/queries/notification-detection";
import { validateMovementForm, type MovementFormWarnings } from "../../features/movements/lib/form-validation";
import { StepAccountsAndAmounts } from "../../features/movements/components/form/steps/StepAccountsAndAmounts";
import { StepDetails } from "../../features/movements/components/form/steps/StepDetails";

// Tipos y helpers puros extraídos a features/movements/lib/movement-form-support.ts
// (fase 1 del refactor R7). Alias locales para no tocar los ~100 usos internos.
import { getInitialMovementForm as getInitialForm, readMovementLinkedEventId, type CategoryFeedbackIntent, type CategorySuggestionState, isMovementFormDirty, type MovementFormState as FormState, type MovementFormStep as Step } from "../../features/movements/lib/movement-form-support";

type Props = {
  visible: boolean;
  onClose: () => void;
  onSuccess?: () => void;
  entranceAnimation?: BottomSheetEntranceAnimation;
  defaultType?: MovementType;
  initialAccountId?: number;
  editMovement?: MovementRecord;
  /** "Repetir movimiento" / plantillas: prellena todo pero CREA uno nuevo con fecha de hoy. */
  duplicateMovement?: MovementDuplicateSource | null;
};

/** Subset de MovementRecord suficiente para prellenar; las plantillas también lo cumplen. */
export type MovementDuplicateSource = Pick<
  MovementRecord,
  | "movementType"
  | "sourceAccountId"
  | "destinationAccountId"
  | "sourceAmount"
  | "destinationAmount"
  | "description"
  | "categoryId"
  | "spendTypeId"
  | "counterpartyId"
  | "notes"
>;

/** Movimientos que forman parte de una operación compuesta (pago de deuda, llegada de ingreso, pago de suscripción): editarlos solo aquí los desincronizaría. */
function isLinkedMovement(movement: MovementRecord | undefined): boolean {
  if (!movement) return false;
  const metadata = movement.metadata && typeof movement.metadata === "object" && !Array.isArray(movement.metadata) ? movement.metadata : null;
  return (
    movement.movementType === "subscription_payment" ||
    movement.movementType === "obligation_payment" ||
    movement.movementType === "obligation_opening" ||
    movement.subscriptionId != null ||
    movement.obligationId != null ||
    Boolean(metadata?.recurring_income_confirmed_arrival)
  );
}

export function MovementForm({ visible, onClose, onSuccess, entranceAnimation, defaultType = "expense", initialAccountId, editMovement, duplicateMovement }: Props) {
  const { profile } = useAuth();
  const { activeWorkspaceId, activeWorkspace } = useWorkspace();
  const { showToast, showRichToast, showErrorToast } = useToast();
  const haptics = useHaptics();
  const queryClient = useQueryClient();

  const {
    lastMovementAccountId,
    setLastMovementAccountId,
  } = useUiStore();

  const { data: snapshot } = useWorkspaceSnapshotQuery(profile, activeWorkspaceId);
  const createMovement = useCreateMovementMutation(activeWorkspaceId);
  const deleteMovement = useDeleteMovementMutation(activeWorkspaceId);
  const updateMovement = useUpdateMovementMutation(activeWorkspaceId);
  const createCategory = useCreateCategoryMutation(activeWorkspaceId);
  const createCounterparty = useCreateCounterpartyMutation(activeWorkspaceId);
  const createSubscription = useCreateSubscriptionMutation(activeWorkspaceId);
  const createRecurringIncome = useCreateRecurringIncomeMutation(activeWorkspaceId);
  // El formulario permanece montado dentro de su sheet aun cuando esta cerrado. Mantener los
  // hooks incondicionales, pero no cargar datos auxiliares hasta que el usuario lo abra.
  const { data: dashboardAnalytics } = useDashboardAnalyticsQuery(
    visible ? activeWorkspaceId : null,
    visible ? profile?.id : null,
  );
  const entitlementQuery = useUserEntitlementQuery(
    visible ? profile?.id ?? null : null,
    visible ? profile?.email ?? null : null,
  );
  const persistLearningFeedback = usePersistLearningFeedbackMutation(activeWorkspaceId, profile?.id);
  const {
    data: editMovementAttachments = [],
    isLoading: editMovementAttachmentsLoading,
    isError: editMovementAttachmentsError,
    refetch: reloadMovementAttachments,
  } = useMovementAttachmentsQuery(
    visible && editMovement ? editMovement.workspaceId : null,
    visible && editMovement ? editMovement.id : null,
  );

  // -- Smart suggestions -----------------------------------------------------
  // Gated en `visible` como las demas queries de este archivo: el formulario vive montado
  // dentro de una hoja cerrada, asi que sin el gate esto se pedia en cada arranque de la app
  // para una pantalla que nadie abrio (medido: aparecia entre las queries que bloqueaban).
  const { data: patternMovements } = useMovementPatternsQuery(visible ? activeWorkspaceId : null);
  const patternMaps = useMemo(
    () => (patternMovements ? buildPatternMaps(patternMovements) : null),
    [patternMovements],
  );
  const [catSuggestionId, setCatSuggestionId] = useState<number | null>(null);
  const [cpSuggestionId, setCpSuggestionId] = useState<number | null>(null);
  const descDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isEditing = Boolean(editMovement);
  const linkedEventId = useMemo(
    () => readMovementLinkedEventId(editMovement?.metadata),
    [editMovement?.metadata],
  );

  const notesRef = useRef<TextInput>(null);
  const sheetScrollRef = useRef<ScrollView>(null);
  const descriptionRef = useRef<TextInput>(null);

  const [step, setStep] = useState<Step>(1);
  const [discardVisible, setDiscardVisible] = useState(false);
  const [categoryPickerOpen, setCategoryPickerOpen] = useState(false);
  const [counterpartyPickerOpen, setCounterpartyPickerOpen] = useState(false);
  const [spendTypePickerOpen, setSpendTypePickerOpen] = useState(false);
  const { data: spendTypes = [] } = useSpendTypesQuery(activeWorkspaceId);
  const [sourceAccountPickerOpen, setSourceAccountPickerOpen] = useState(false);
  const [destinationAccountPickerOpen, setDestinationAccountPickerOpen] = useState(false);
  const [form, setForm] = useState<FormState>(() => getInitialForm(defaultType));
  const [errors, setErrors] = useState<Partial<Record<keyof FormState, string>>>({});
  const [warnings, setWarnings] = useState<MovementFormWarnings>({});
  const [submitError, setSubmitError] = useState("");
  const [cleanupAppliedText, setCleanupAppliedText] = useState<string | null>(null);
  // Debe ser un ref: volver a false tras un error no puede reactivar el efecto de
  // inicialización y borrar el formulario, los adjuntos ni la clave de idempotencia.
  const isClosingAfterSubmitRef = useRef(false);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [savedMovementId, setSavedMovementId] = useState<number | undefined>(editMovement?.id);
  const [categoryFeedbackIntent, setCategoryFeedbackIntent] = useState<CategoryFeedbackIntent | null>(null);
  const [linkedSubscriptionId, setLinkedSubscriptionId] = useState<number | null>(editMovement?.subscriptionId ?? null);
  const [linkedRecurringIncomeId, setLinkedRecurringIncomeId] = useState<number | null>(null);
  // Split de montos: null = apagado; activo solo para gasto en creación.
  const [splitLines, setSplitLines] = useState<SplitLine[] | null>(null);
  const [splitSheetOpen, setSplitSheetOpen] = useState(false);
  const [dateTimeOpen, setDateTimeOpen] = useState(false);
  const attachmentsHydratedRef = useRef<string | null>(null);
  const initialAttachmentSignatureRef = useRef("::ready");
  // Anti-doble-tap síncrono: evita crear el movimiento 2-3 veces si el usuario toca Guardar
  // rápido antes de que el botón refleje el estado loading.
  const submittingRef = useRef(false);
  // Clave de idempotencia por sesión de submit: se genera en el primer intento de guardar,
  // se reutiliza en reintentos del MISMO intento (error de red → volver a tocar Guardar)
  // y se descarta tras el éxito. Si el insert llegó al servidor pero la respuesta se perdió,
  // el retry devuelve el movimiento existente en lugar de duplicarlo.
  const submitDedupeKeyRef = useRef<string | null>(null);

  const attachmentSignature = useMemo(() => {
    const persisted = attachments
      .filter((attachment) => attachment.storagePath)
      .map((attachment) => attachment.storagePath as string)
      .sort()
      .join("|");
    return `${persisted}::${attachments.some((attachment) => attachment.isUploading) ? "uploading" : "ready"}`;
  }, [attachments]);

  const baseCurrency = activeWorkspace?.baseCurrencyCode ?? "PEN";
  const accounts = snapshot?.accounts ?? [];
  const frequentTransferPair = useFrequentTransferPairQuery(
    visible && form.movementType === "transfer" ? activeWorkspaceId : null,
  ).data ?? null;
  const categories = snapshot?.categories ?? [];
  const counterparties = snapshot?.counterparties ?? [];
  const exchangeRates = snapshot?.exchangeRates ?? [];

  const {
    activeAccountsSorted,
    destinationAccountsSorted,
    categoriesForPicker,
    sourceAccount,
    destinationAccount,
    sourceAmountNum,
    destinationAmountNum,
    transferCurrenciesDiffer,
  } = useMovementCreationController({
    accounts,
    categories,
    movementType: form.movementType,
    sourceAccountId: form.sourceAccountId,
    destinationAccountId: form.destinationAccountId,
    sourceAmount: form.sourceAmount,
    destinationAmount: form.destinationAmount,
  });
  // Sync en background de comprobantes tras guardar (fase 5 del refactor R7).
  const attachmentSync = useMovementAttachmentSync(activeWorkspaceId);
  // Tipo de cambio de transferencias multi-moneda (fase 2 del refactor R7).
  const fx = useTransferFxController({
    visible,
    movementType: form.movementType,
    transferCurrenciesDiffer,
    sourceAccount,
    destinationAccount,
    exchangeRates,
    sourceAmountNum,
    destinationAmountNum,
    destinationAmount: form.destinationAmount,
    onAutoDestinationAmount: (value: string) => patch({ destinationAmount: value }),
  });
  const counterpartiesSorted = useMemo(() => sortByName(counterparties), [counterparties]);
  const selectedRecurringCategory = form.categoryId != null
    ? categories.find((category) => category.id === form.categoryId) ?? null
    : null;
  const selectedRecurringCounterparty = form.counterpartyId != null
    ? counterparties.find((counterparty) => counterparty.id === form.counterpartyId) ?? null
    : null;
  const budgetImpactAccount = form.sourceAccountId != null
    ? accounts.find((account) => account.id === form.sourceAccountId) ?? null
    : null;
  const recurringSuggestionHistory = useMemo<MovementRecurringHistoryItem[]>(() => {
    return (patternMovements ?? [])
      .filter((movement) => movement.id !== editMovement?.id)
      .map((movement) => ({
        id: movement.id,
        movementType: movement.movement_type,
        occurredAt: movement.occurred_at,
        description: movement.description ?? "",
        amount: patternMovementAmount(movement),
        categoryId: movement.category_id ?? null,
        counterpartyId: movement.counterparty_id ?? null,
      }));
  }, [editMovement?.id, patternMovements]);
  const descriptionCleanupAmount = form.movementType === "income" ? destinationAmountNum : sourceAmountNum;
  const suggestionCurrency = (form.movementType === "income" ? destinationAccount : sourceAccount)?.currencyCode ?? baseCurrency;
  // Memoize to avoid dateStrToISO (which includes current ms) from producing a
  // new string on every render and invalidating AI hook stable keys.
  const occurredAtISO = useMemo(() => dateTimeStrToISO(form.occurredAt, form.occurredTime), [form.occurredAt, form.occurredTime]);
  const { cleanup: descriptionCleanup } = useMovementDescriptionCleanup({
    enabled: Boolean(visible && form.movementType !== "transfer" && form.description !== cleanupAppliedText),
    workspaceId: activeWorkspaceId,
    surface: "movement_form",
    rawDescription: form.description,
    amount: descriptionCleanupAmount > 0 ? descriptionCleanupAmount : null,
    currencyCode: suggestionCurrency,
    proAccessEnabled: entitlementQuery.data?.proAccessEnabled,
  });
  const counterpartyDescriptionForSuggestion = descriptionCleanup?.cleanedDescription ?? form.description;
  const { suggestion: recurringSuggestion } = useMovementRecurringAiSuggestion({
    enabled: Boolean(visible && !isEditing && form.movementType !== "transfer"),
    workspaceId: activeWorkspaceId,
    surface: "movement_form",
    description: counterpartyDescriptionForSuggestion,
    movementType: form.movementType === "income" ? "income" : "expense",
    amount: descriptionCleanupAmount > 0 ? descriptionCleanupAmount : null,
    currencyCode: suggestionCurrency,
    occurredAt: occurredAtISO,
    category: selectedRecurringCategory,
    counterparty: selectedRecurringCounterparty,
    recentMovements: recurringSuggestionHistory,
    subscriptions: snapshot?.subscriptions ?? [],
    recurringIncome: snapshot?.recurringIncome ?? [],
    proAccessEnabled: entitlementQuery.data?.proAccessEnabled,
  });
  const { impact: budgetImpact } = useMovementBudgetImpact({
    enabled: Boolean(visible && form.movementType === "expense" && form.categoryId != null),
    workspaceId: activeWorkspaceId,
    surface: "movement_form",
    movement: sourceAmountNum > 0
      ? {
        movementType: "expense",
        occurredAt: occurredAtISO,
        description: counterpartyDescriptionForSuggestion,
        amount: sourceAmountNum,
        currencyCode: budgetImpactAccount?.currencyCode ?? baseCurrency,
        categoryId: form.categoryId,
        categoryName: selectedRecurringCategory?.name ?? null,
        counterpartyName: selectedRecurringCounterparty?.name ?? null,
        accountId: form.sourceAccountId,
        accountName: budgetImpactAccount?.name ?? null,
      }
      : null,
    budgets: snapshot?.budgets ?? [],
    exchangeRates,
    workspaceBaseCurrencyCode: baseCurrency,
    proAccessEnabled: entitlementQuery.data?.proAccessEnabled,
  });
  const {
    suggestion: aiCounterpartySuggestion,
    isLoading: aiCounterpartySuggestionLoading,
  } = useMovementCounterpartyAiSuggestion({
    enabled: Boolean(visible && form.counterpartyId == null && form.movementType !== "transfer"),
    workspaceId: activeWorkspaceId,
    surface: "movement_form",
    description: counterpartyDescriptionForSuggestion,
    movementType: form.movementType === "income" ? "income" : "expense",
    amount: descriptionCleanupAmount > 0 ? descriptionCleanupAmount : null,
    currencyCode: suggestionCurrency,
    counterparties: counterpartiesSorted,
    proAccessEnabled: entitlementQuery.data?.proAccessEnabled,
  });

  // Sugerencias de categoría (aprendida/algorítmica/IA), riesgo y cuenta sugerida
  // (fase 4 del refactor R7).
  const {
    bestCategorySuggestion,
    aiCategorySuggestionLoading,
    movementRisk,
    accountSuggestionId,
  } = useMovementFormSuggestions({
    visible,
    movementType: form.movementType,
    categoryId: form.categoryId,
    counterpartyId: form.counterpartyId,
    description: form.description,
    sourceAccountId: form.sourceAccountId,
    destinationAccountId: form.destinationAccountId,
    occurredAtISO,
    sourceAmountNum,
    destinationAmountNum,
    editMovementId: editMovement?.id,
    patternMovements,
    patternMaps,
    learningFeedback: dashboardAnalytics?.learningFeedback,
    categoriesForPicker,
    categories,
    counterparties,
    accounts,
    suggestionCurrency,
    activeWorkspaceId,
    proAccessEnabled: entitlementQuery.data?.proAccessEnabled,
  });

  // -- Suggestion effects ----------------------------------------------------

  // Description / counterparty ? suggest category (only when no category is selected yet)
  useEffect(() => {
    if (!patternMaps || form.categoryId !== null) {
      setCatSuggestionId(null);
      return;
    }
    if (descDebounceRef.current) clearTimeout(descDebounceRef.current);

    const trimmed = form.description.trim();
    if (trimmed.length > 2) {
      descDebounceRef.current = setTimeout(() => {
        let suggested = suggestCategoryFromDescription(trimmed, patternMaps);
        if (!suggested && form.counterpartyId !== null) {
          suggested = suggestCategoryFromCounterparty(form.counterpartyId, patternMaps);
        }
        setCatSuggestionId(suggested);
      }, 350);
    } else if (form.counterpartyId !== null) {
      const suggested = suggestCategoryFromCounterparty(form.counterpartyId, patternMaps);
      setCatSuggestionId(suggested);
    } else {
      setCatSuggestionId(null);
    }

    return () => { if (descDebounceRef.current) clearTimeout(descDebounceRef.current); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.description, form.categoryId, form.counterpartyId, patternMaps]);

  // Category ? suggest counterparty (only when no counterparty is selected yet)
  useEffect(() => {
    if (!patternMaps || form.counterpartyId !== null || form.categoryId === null) {
      setCpSuggestionId(null);
      return;
    }
    const suggested = suggestCounterpartyFromCategory(form.categoryId, patternMaps);
    setCpSuggestionId(suggested);
  }, [form.categoryId, form.counterpartyId, patternMaps]);

  // Reset suggestions when form closes or step changes
  useEffect(() => {
    if (!visible) { setCatSuggestionId(null); setCpSuggestionId(null); }
  }, [visible]);

  // Reset on open / populate when editing
  useEffect(() => {
    if (!visible) {
      isClosingAfterSubmitRef.current = false;
      return;
    }
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    if (isClosingAfterSubmitRef.current) return;
    attachmentsHydratedRef.current = null;
    initialAttachmentSignatureRef.current = "::ready";
    // Sesión nueva del formulario = intento de registro nuevo: si quedó una clave de un
    // intento fallido anterior, no debe deduplicar contra este movimiento distinto.
    submitDedupeKeyRef.current = null;
    if (editMovement) {
      const occurredDate = editMovement.occurredAt
        ? isoToDateStr(editMovement.occurredAt)
        : todayPeru();
      setForm({
        movementType: editMovement.movementType,
        status: editMovement.status,
        sourceAccountId: editMovement.sourceAccountId ?? null,
        destinationAccountId: editMovement.destinationAccountId ?? null,
        sourceAmount: editMovement.sourceAmount ? String(editMovement.sourceAmount) : "",
        destinationAmount: editMovement.destinationAmount ? String(editMovement.destinationAmount) : "",
        description: editMovement.description ?? "",
        categoryId: editMovement.categoryId ?? null,
        spendTypeId: editMovement.spendTypeId ?? null,
        counterpartyId: null,
        occurredAt: occurredDate,
        occurredTime: editMovement.occurredAt ? isoToTimeStr(editMovement.occurredAt) : nowTimePeru(),
        notes: editMovement.notes ?? "",
      });
      setStep(1); // Editar aterriza en monto y cuenta, que ahora es el paso 1
    } else if (duplicateMovement) {
      // Repetir movimiento: mismo contenido, fecha de HOY, siempre como creación nueva
      // (posted). El usuario aterriza en el paso de monto para confirmar/ajustar.
      setForm({
        movementType: duplicateMovement.movementType,
        status: "posted",
        sourceAccountId: duplicateMovement.sourceAccountId ?? null,
        destinationAccountId: duplicateMovement.destinationAccountId ?? null,
        sourceAmount: duplicateMovement.sourceAmount ? String(duplicateMovement.sourceAmount) : "",
        destinationAmount: duplicateMovement.destinationAmount ? String(duplicateMovement.destinationAmount) : "",
        description: duplicateMovement.description ?? "",
        categoryId: duplicateMovement.categoryId ?? null,
        spendTypeId: duplicateMovement.spendTypeId ?? null,
        counterpartyId: duplicateMovement.counterpartyId ?? null,
        occurredAt: todayPeru(),
        occurredTime: nowTimePeru(),
        notes: duplicateMovement.notes ?? "",
      });
      setStep(1);
    } else {
      setStep(1);
      const initial = getInitialForm(defaultType);
      if (initialAccountId) {
        initial.sourceAccountId = initialAccountId;
      }
      // Si el form abre directo como transferencia, prellenar con el par más usado.
      if (defaultType === "transfer" && !initialAccountId && frequentTransferPair) {
        const source = accounts.find((account) => account.id === frequentTransferPair.sourceAccountId && !account.isArchived);
        const dest = accounts.find((account) => account.id === frequentTransferPair.destinationAccountId && !account.isArchived);
        if (source && dest && source.id !== dest.id) {
          initial.sourceAccountId = source.id;
          initial.destinationAccountId = dest.id;
        }
      }
      setForm(initial);
    }
    setErrors({});
    setWarnings({});
    setSubmitError("");
    setAttachments([]);
    setSavedMovementId(editMovement?.id);
    setCategoryFeedbackIntent(null);
    setLinkedSubscriptionId(editMovement?.subscriptionId ?? null);
    setLinkedRecurringIncomeId(null);
    setSplitLines(null);
    fx.resetFxState(Boolean((editMovement ?? duplicateMovement)?.destinationAmount));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, editMovement, duplicateMovement, defaultType, initialAccountId]);

  // El par frecuente puede llegar después de abrir el form (query async). Si el form está
  // en transferencia NUEVA sin cuentas elegidas, prellénalo cuando los datos estén listos.
  // No reinicia el form ni pisa una selección del usuario (guardas en setForm).
  useEffect(() => {
    if (!visible || isEditing || form.movementType !== "transfer") return;
    if (form.sourceAccountId != null || form.destinationAccountId != null) return;
    applyTransferDefaultsIfEmpty();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, isEditing, form.movementType, form.sourceAccountId, form.destinationAccountId, frequentTransferPair, accounts]);

  useEffect(() => {
    if (!visible || !isEditing || !editMovement || editMovementAttachmentsLoading) return;
    const sourceKey = `${editMovement.id}:${editMovementAttachments.map((attachment) => attachment.filePath).join("|")}`;
    if (attachmentsHydratedRef.current === sourceKey) return;

    const hydratedAttachments = editMovementAttachments.map((attachment) => ({
      uri: attachment.signedUrl,
      storagePath: attachment.filePath,
      isUploading: false,
    }));
    attachmentsHydratedRef.current = sourceKey;
    initialAttachmentSignatureRef.current = `${hydratedAttachments
      .map((attachment) => attachment.storagePath ?? "")
      .sort()
      .join("|")}::ready`;
    setAttachments(hydratedAttachments);
  }, [editMovement, editMovementAttachments, editMovementAttachmentsLoading, isEditing, visible]);

  function patch(partial: Partial<FormState>) {
    setForm((prev) => ({ ...prev, ...partial }));
  }

  // Prellena origen→destino con el par de transferencia más usado al cambiar a "transfer"
  // en un movimiento NUEVO, solo si el usuario aún no eligió cuentas (no pisa su selección).
  // Iguala el default del overlay nativo y del registro rápido (consistencia entre vías).
  function applyTransferDefaultsIfEmpty() {
    if (isEditing || !frequentTransferPair) return;
    const source = accounts.find((account) => account.id === frequentTransferPair.sourceAccountId && !account.isArchived);
    const dest = accounts.find((account) => account.id === frequentTransferPair.destinationAccountId && !account.isArchived);
    if (!source || !dest || source.id === dest.id) return;
    setForm((prev) => {
      if (prev.movementType !== "transfer" || prev.sourceAccountId != null || prev.destinationAccountId != null) return prev;
      return { ...prev, sourceAccountId: source.id, destinationAccountId: dest.id };
    });
  }

  /* Lo que se ve en la fila cuando el movimiento no trae tipo propio: el de su categoría. No se
     copia al estado — se muestra y se hereda al calcular, así el historial sigue al defecto. */
  const inheritedSpendType = (() => {
    if (form.categoryId == null) return null;
    const category = categoriesForPicker.find((item) => item.id === form.categoryId);
    if (category?.defaultSpendTypeId == null) return null;
    return spendTypes.find((type) => type.id === category.defaultSpendTypeId) ?? null;
  })();
  const shownSpendType = form.spendTypeId != null
    ? spendTypes.find((type) => type.id === form.spendTypeId) ?? null
    : inheritedSpendType;

  function selectCategoryManually(id: number | null) {
    patch({ categoryId: id });
    if (id == null) {
      setCategoryFeedbackIntent(null);
      return;
    }
    const category = categoriesForPicker.find((item) => item.id === id);
    setCategoryFeedbackIntent({
      kind: "manual_category_change",
      categoryId: id,
      categoryName: category?.name ?? null,
      confidence: null,
      reasons: ["elegida manualmente en el formulario"],
    });
  }

  async function applyCategorySuggestion(suggestion: CategorySuggestionState) {
    let nextCategoryId = suggestion.categoryId;
    let nextCategoryName = suggestion.categoryName;

    if (nextCategoryId == null && suggestion.newCategoryName) {
      const normalizedNewName = normalizeAnalyticsText(suggestion.newCategoryName);
      const existing = categoriesForPicker.find((category) => normalizeAnalyticsText(category.name) === normalizedNewName);
      if (existing) {
        nextCategoryId = existing.id;
        nextCategoryName = existing.name;
      } else {
        const created = await createCategory.mutateAsync({
          name: suggestion.newCategoryName,
          kind: form.movementType === "income" ? "income" : "expense",
        });
        nextCategoryId = created.id;
        nextCategoryName = suggestion.newCategoryName;
        showToast("Categoría creada", "success");
      }
    }

    if (nextCategoryId == null) return;
    patch({ categoryId: nextCategoryId });
    setCategoryFeedbackIntent({
      kind: "accepted_category_suggestion",
      categoryId: nextCategoryId,
      categoryName: nextCategoryName,
      confidence: suggestion.confidence,
      reasons: suggestion.reasons,
      source: suggestion.source,
    });
  }

  async function applyCounterpartySuggestion(suggestion: CounterpartySuggestionResult) {
    if (createCounterparty.isPending) return;
    if (suggestion.type === "existing_counterparty" && suggestion.counterpartyId) {
      patch({ counterpartyId: suggestion.counterpartyId });
      haptics.success();
      return;
    }
    if (suggestion.type !== "new_counterparty" || !suggestion.newCounterpartyName) return;
    const normalizedNewName = normalizeAnalyticsText(suggestion.newCounterpartyName);
    const existing = counterpartiesSorted.find((counterparty) => normalizeAnalyticsText(counterparty.name) === normalizedNewName);
    if (existing) {
      patch({ counterpartyId: existing.id });
      haptics.success();
      return;
    }
    try {
      const created = await createCounterparty.mutateAsync({
        name: suggestion.newCounterpartyName,
        type: suggestion.counterpartyType,
      });
      patch({ counterpartyId: created.id });
      haptics.success();
      showToast("Contacto creado", "success", suggestion.newCounterpartyName);
    } catch (error) {
      showErrorToast("No se pudo crear el contacto", error);
    }
  }

  async function applyRecurringSuggestion(suggestion: MovementRecurringSuggestionResult) {
    if (!suggestion.name || !suggestion.frequency || !descriptionCleanupAmount) return;
    const fields = recurringFrequencyToSubscriptionFields(suggestion.frequency);
    const date = form.occurredAt;
    const day = new Date(`${date}T12:00:00`).getDay();
    const dayOfMonth = Math.max(1, Math.min(31, Number(date.slice(8, 10)) || 1));
    try {
      if (suggestion.type === "subscription") {
        const created = await createSubscription.mutateAsync({
          name: suggestion.name,
          vendorPartyId: form.counterpartyId,
          accountId: form.sourceAccountId,
          categoryId: form.categoryId,
          amount: descriptionCleanupAmount,
          currencyCode: suggestionCurrency,
          frequency: fields.frequency,
          intervalCount: fields.intervalCount,
          dayOfMonth: fields.frequency === "monthly" || fields.frequency === "quarterly" || fields.frequency === "yearly" ? dayOfMonth : null,
          dayOfWeek: fields.frequency === "weekly" ? day : null,
          startDate: date,
          nextDueDate: date,
          endDate: null,
          remindDaysBefore: 3,
          autoCreateMovement: false,
          description: form.description.trim() || null,
          notes: `Creada desde sugerencia recurrente (${Math.round(suggestion.confidence * 100)}%).`,
        });
        setLinkedSubscriptionId(created.id);
        showToast("Suscripción creada", "success");
      } else if (suggestion.type === "recurring_income") {
        const created = await createRecurringIncome.mutateAsync({
          name: suggestion.name,
          payerPartyId: form.counterpartyId,
          accountId: form.destinationAccountId,
          categoryId: form.categoryId,
          amount: descriptionCleanupAmount,
          currencyCode: suggestionCurrency,
          frequency: fields.frequency,
          intervalCount: fields.intervalCount,
          dayOfMonth: fields.frequency === "monthly" || fields.frequency === "quarterly" || fields.frequency === "yearly" ? dayOfMonth : null,
          dayOfWeek: fields.frequency === "weekly" ? day : null,
          startDate: date,
          nextExpectedDate: date,
          endDate: null,
          remindDaysBefore: 3,
          description: form.description.trim() || null,
          notes: `Creado desde sugerencia recurrente (${Math.round(suggestion.confidence * 100)}%).`,
        });
        setLinkedRecurringIncomeId(created.id);
        showToast("Ingreso fijo creado", "success");
      }
      haptics.success();
    } catch (error) {
      showErrorToast("No se pudo crear el pago recurrente", error);
    }
  }

  function persistCategoryLearning(movementId: number, description: string) {
    if (form.categoryId == null) return;
    const previousCategoryId = editMovement?.categoryId ?? null;
    const categoryChanged = form.categoryId !== previousCategoryId;
    if (!categoryChanged && categoryFeedbackIntent?.kind !== "accepted_category_suggestion") return;

    const category = categoriesForPicker.find((item) => item.id === form.categoryId);
    const intent = categoryFeedbackIntent?.categoryId === form.categoryId
      ? categoryFeedbackIntent
      : {
        kind: "manual_category_change" as const,
        categoryId: form.categoryId,
        categoryName: category?.name ?? null,
        confidence: null,
        reasons: ["categoría final elegida en el formulario"],
      };

    void persistLearningFeedback.mutateAsync({
      movementId,
      feedbackKind: intent.kind,
      normalizedDescription: normalizeAnalyticsText(description) || null,
      previousCategoryId,
      acceptedCategoryId: form.categoryId,
      confidence: intent.confidence ?? (intent.kind === "accepted_category_suggestion" ? 0.7 : null),
      source: intent.source === "deepseek" ? "movement-form-ai" : "movement-form",
      metadata: {
        categoryName: intent.categoryName ?? category?.name ?? null,
        reasons: intent.reasons ?? [],
        aiProvider: intent.source === "deepseek" ? "deepseek" : null,
        movementType: form.movementType,
        counterpartyId: form.counterpartyId,
        sourceAccountId: form.sourceAccountId,
        destinationAccountId: form.destinationAccountId,
        amount: form.movementType === "income" ? destinationAmountNum : sourceAmountNum,
      },
    }).catch((error) => {
      if (__DEV__) console.warn("[MovementForm] learning feedback failed", error);
    });
  }

  // El split solo aplica a gastos: cambiar de tipo lo apaga.
  useEffect(() => {
    /* Un ingreso también se reparte —parte venta, parte reembolso— y lo único que cambia es de
       qué lado suma en los informes, que el movimiento ya sabe. La transferencia no tiene
       categoría: mover plata entre cuentas propias no es gasto ni ingreso. */
    if (form.movementType === "transfer" && splitLines) setSplitLines(null);
  }, [form.movementType, splitLines]);


  // Proyecciones de saldo del preview (fase 3 del refactor R7).
  const {
    originalSourceAccount,
    originalDestinationAccount,
    projectedSourceBalance,
    projectedDestBalance,
    revertedOriginalSourceBalance,
    revertedOriginalDestBalance,
  } = useBalanceImpactPreview({
    accounts,
    editMovement,
    isEditing,
    movementType: form.movementType,
    sourceAccount,
    destinationAccount,
    sourceAmountNum,
    destinationAmountNum,
    transferCurrenciesDiffer,
  });
  const hasAttachmentChanges = attachmentSignature !== initialAttachmentSignatureRef.current;

  /* Saldo contra el que se avisa "supera el saldo". Al editar suma de vuelta lo que el propio
     movimiento ya descontó de la cuenta; sin eso, abrir un gasto ya registrado avisaba de que
     superaba el saldo. Ver features/movements/lib/available-balance.ts. */
  const sourceAvailableBalance = availableSourceBalance({
    currentBalance: sourceAccount?.currentBalance ?? null,
    selectedSourceAccountId: form.sourceAccountId,
    editing: isEditing ? editMovement ?? null : null,
  });

  // Live warnings (overdraft, fecha futura) — barato, pura, sin re-render extra.
  useEffect(() => {
    const result = validateMovementForm(
      {
        movementType: form.movementType,
        status: form.status,
        sourceAccountId: form.sourceAccountId,
        destinationAccountId: form.destinationAccountId,
        sourceAmount: form.sourceAmount,
        destinationAmount: form.destinationAmount,
        occurredAt: form.occurredAt,
      },
      {
        sourceCurrencyCode: sourceAccount?.currencyCode ?? null,
        destinationCurrencyCode: destinationAccount?.currencyCode ?? null,
        hasTransferFxAvailable: Boolean(fx.transferManualRate || fx.transferBaseFxSuggestion),
        sourceAccountBalance: sourceAvailableBalance,
        todayYmd: todayPeru(),
      },
    );
    setWarnings(result.warnings);
  }, [
    form,
    sourceAccount,
    sourceAvailableBalance,
    destinationAccount,
    fx.transferManualRate,
    fx.transferBaseFxSuggestion,
  ]);

  // --- Validation per step ---
  /**
   * Lo que hace falta para que el movimiento sea VALIDO: monto y cuenta.
   *
   * El paso de detalles no tiene un solo campo obligatorio —descripcion, categoria,
   * contraparte, notas y comprobantes lo dicen en su propia etiqueta—, asi que con esto ya se
   * puede guardar y los detalles pasan a ser un destino, no un peaje.
   */
  function validateAmountStep(): boolean {
    const result = validateMovementForm(
      {
        movementType: form.movementType,
        status: form.status,
        sourceAccountId: form.sourceAccountId,
        destinationAccountId: form.destinationAccountId,
        sourceAmount: form.sourceAmount,
        destinationAmount: form.destinationAmount,
        occurredAt: form.occurredAt,
      },
      {
        sourceCurrencyCode: sourceAccount?.currencyCode ?? null,
        destinationCurrencyCode: destinationAccount?.currencyCode ?? null,
        hasTransferFxAvailable: Boolean(fx.transferManualRate || fx.transferBaseFxSuggestion),
        sourceAccountBalance: sourceAvailableBalance,
        todayYmd: todayPeru(),
      },
    );
    setErrors(result.errors);
    setWarnings(result.warnings);
    return result.valid;
  }


  // Auto-generate description if user left it empty
  function buildDescription(): string {
    if (form.description.trim()) return form.description.trim();
    const parts: string[] = [];
    if (form.categoryId) {
      const cat = categories.find((c) => c.id === form.categoryId);
      if (cat) parts.push(cat.name);
    }
    if (form.counterpartyId) {
      const cp = counterparties.find((c) => c.id === form.counterpartyId);
      if (cp) parts.push(cp.name);
    }
    const account = form.movementType === "income" ? destinationAccount : sourceAccount;
    if (account) parts.push(account.name);
    if (parts.length > 0) return parts.join(" · ");
    const labels: Record<MovementType, string> = {
      expense: "Gasto",
      income: "Ingreso",
      transfer: "Transferencia",
      obligation_opening: "Apertura de obligación",
      obligation_payment: "Pago de obligación",
      subscription_payment: "Pago de suscripción",
      refund: "Reembolso",
      adjustment: "Ajuste",
    };
    return labels[form.movementType] ?? form.movementType;
  }

  function goNext() {
    haptics.selection();
    setStep(2);
  }

  function goBack() {
    haptics.light();
    setStep(1);
  }

  async function handleSubmit() {
    setSubmitError("");
    // Se puede guardar desde el paso 1, asi que la validacion corre entera aunque el paso de
    // detalles no se haya abierto nunca.
    if (!validateAmountStep()) {
      haptics.error();
      setStep(1);
      return;
    }
    // Anti-doble-tap: ignorar si ya hay un guardado en vuelo (evita movimientos duplicados).
    if (submittingRef.current) return;
    submittingRef.current = true;

    try {
      isClosingAfterSubmitRef.current = true;
      const autoDesc = buildDescription();
      let backgroundAttachmentSync: (() => void) | null = null;
      const isTransfer = form.movementType === "transfer";
      const effectiveDestAmount = isTransfer && !transferCurrenciesDiffer
        ? sourceAmountNum
        : destinationAmountNum;
      const effectiveFxRate = isTransfer && transferCurrenciesDiffer && sourceAmountNum > 0
        ? effectiveDestAmount / sourceAmountNum
        : null;
      /* El total que se reparte y el lado en el que va cada línea dependen del tipo: un gasto
         sale de la cuenta de origen y un ingreso entra en la de destino. Sin esto, habilitar la
         división para ingresos la habría guardado entera y en silencio. */
      const isIncomeSplit = form.movementType === "income";
      const splitTotal = isIncomeSplit ? effectiveDestAmount : sourceAmountNum;
      /* Solo se toca el lado que corresponde: el builder ya anula el otro según el tipo, así
         que pasarle `sourceAmount: null` en un ingreso sería repetir su trabajo con un tipo que
         no acepta. */
      const splitAmountPatch = (amount: number) => (isIncomeSplit
        ? { destinationAmount: amount }
        : { sourceAmount: amount });

      const movementContract = {
        movementType: form.movementType,
        status: form.status,
        occurredAt: dateTimeStrToISO(form.occurredAt, form.occurredTime),
        description: autoDesc,
        notes: form.notes.trim() || null,
        sourceAccountId: form.sourceAccountId,
        sourceAmount: sourceAmountNum,
        destinationAccountId: form.destinationAccountId,
        destinationAmount: effectiveDestAmount,
        transferCurrenciesDiffer,
        fxRate: effectiveFxRate,
        categoryId: form.categoryId,
        spendTypeId: form.spendTypeId,
        counterpartyId: form.counterpartyId,
        subscriptionId: linkedSubscriptionId,
      };
      if (isEditing && editMovement) {
        if (splitLines && form.movementType !== "transfer" && linkedEventId == null && !hasSplitGroup(editMovement.metadata)) {
          // Conversión simple→split: el movimiento original se vuelve la línea 1
          // (conserva id, adjuntos y dedupe); las demás líneas se crean como hermanas.
          const splitValidation = validateSplit(splitLines, splitTotal ?? 0);
          if (!splitValidation.valid) {
            isClosingAfterSubmitRef.current = false;
            haptics.error();
            setSubmitError(splitValidation.error ?? "Revisa la división de montos");
            return;
          }
          const splitGroup = newClientDedupeKey("split-edit");
          const firstLine = splitLines[0];
          await updateMovement.mutateAsync({
            id: editMovement.id,
            input: {
              ...buildMovementUpdateInput({
                ...movementContract,
                ...splitAmountPatch(parsePositiveAmountInput(firstLine.amount)!),
                description: splitLineDescription(autoDesc, 0, splitLines.length),
                categoryId: firstLine.categoryId,
                spendTypeId: firstLine.spendTypeId ?? null,
              }),
              metadata: splitLineMetadata(editMovement.metadata, splitGroup, 0, splitLines.length),
            },
          });
          for (let index = 1; index < splitLines.length; index++) {
            const line = splitLines[index];
            await createMovement.mutateAsync(buildMovementCreateInput({
              ...movementContract,
              ...splitAmountPatch(parsePositiveAmountInput(line.amount)!),
              description: splitLineDescription(autoDesc, index, splitLines.length),
              categoryId: line.categoryId,
              spendTypeId: line.spendTypeId ?? null,
              metadata: splitLineMetadata(null, splitGroup, index, splitLines.length),
              dedupeKey: `${splitGroup}:split-${index + 1}`,
            }));
          }
          showRichToast({
            type: "success",
            title: `${isIncomeSplit ? "Ingreso" : "Gasto"} dividido en ${splitLines.length} movimientos`,
            subtitle: autoDesc,
          });
          haptics.success();
          onSuccess?.();
          onClose();
          return;
        }
        const updateInput = buildMovementUpdateInput(movementContract);
        await updateMovement.mutateAsync({
          id: editMovement.id,
          input: updateInput,
        });
        persistCategoryLearning(editMovement.id, autoDesc);
        if (activeWorkspaceId && linkedEventId && hasAttachmentChanges) {
          backgroundAttachmentSync = () => attachmentSync.mirrorToObligationEvent(editMovement.id, linkedEventId);
        }
        // Revisión 41b: qué quedó y cuánto, igual que al guardar. Sin Deshacer: revertir una
        // edición exige restaurar los valores anteriores, y eso todavía no existe.
        const updated = describeSavedMovement({
          action: "updated",
          movementType: form.movementType,
          description: updateInput.description,
          sourceAmount: updateInput.sourceAmount,
          destinationAmount: updateInput.destinationAmount,
          sourceCurrency: sourceAccount?.currencyCode ?? null,
          destinationCurrency: destinationAccount?.currencyCode ?? null,
          formatAmount: formatCurrency,
        });
        showRichToast({ type: "update", title: updated.title, subtitle: updated.subtitle ?? undefined });
        if (linkedEventId && activeWorkspaceId) {
          void queryClient.invalidateQueries({ queryKey: ["obligation-events"] });
          void queryClient.invalidateQueries({ queryKey: ["entity-attachments", activeWorkspaceId, "obligation-event", linkedEventId] });
        }
      } else {
        if (!submitDedupeKeyRef.current) {
          submitDedupeKeyRef.current = newClientDedupeKey("form");
        }
        if (splitLines && form.movementType !== "transfer") {
          // Split: un movimiento por línea, enlazados por metadata.split_group.
          // Idempotencia por línea: `${base}:split-N` — un retry tras fallo parcial
          // recupera las líneas ya insertadas en vez de duplicarlas.
          const splitValidation = validateSplit(splitLines, splitTotal ?? 0);
          if (!splitValidation.valid) {
            isClosingAfterSubmitRef.current = false;
            haptics.error();
            setSubmitError(splitValidation.error ?? "Revisa la división de montos");
            return;
          }
          const splitGroup = submitDedupeKeyRef.current;
          let firstCreatedId: number | undefined;
          for (let index = 0; index < splitLines.length; index++) {
            const line = splitLines[index];
            const lineAmount = parsePositiveAmountInput(line.amount)!;
            const linePayload = buildMovementCreateInput({
              ...movementContract,
              ...splitAmountPatch(lineAmount),
              description: splitLineDescription(autoDesc, index, splitLines.length),
              categoryId: line.categoryId,
              spendTypeId: line.spendTypeId ?? null,
              metadata: {
                split_group: splitGroup,
                split_index: index + 1,
                split_total: splitLines.length,
              },
              dedupeKey: `${splitGroup}:split-${index + 1}`,
            });
            const created = await createMovement.mutateAsync(linePayload);
            if (firstCreatedId == null) firstCreatedId = created.id;
          }
          submitDedupeKeyRef.current = null;
          setSavedMovementId(firstCreatedId);
          showRichToast({
            type: "success",
            title: `${isIncomeSplit ? "Ingreso" : "Gasto"} dividido en ${splitLines.length} movimientos`,
            subtitle: autoDesc,
          });
          setLastMovementAccountId(form.sourceAccountId);
          if (attachments.length > 0 && activeWorkspaceId && firstCreatedId != null) {
            const attachTo = firstCreatedId;
            backgroundAttachmentSync = () => attachmentSync.syncDraftAttachments(attachTo, attachments);
          }
          haptics.success();
          onSuccess?.();
          onClose();
          backgroundAttachmentSync?.();
          return;
        }
        const payload = buildMovementCreateInput({
          ...movementContract,
          metadata: {
            recurring_income_id: linkedRecurringIncomeId,
            riskAi: movementRisk?.source === "deepseek" ? movementRisk : null,
            budgetAi: budgetImpact?.source === "deepseek" ? budgetImpact : null,
          },
          dedupeKey: submitDedupeKeyRef.current,
        });
        const created = await createMovement.mutateAsync(payload);
        submitDedupeKeyRef.current = null;
        setSavedMovementId(created.id);
        persistCategoryLearning(created.id, autoDesc);
        // Los comprobantes se sincronizan después de cerrar el formulario para no bloquear la UI.
        // Deshacer elimina el movimiento recién creado (la dedupe key se libera con la fila).
        // Qué se guardó y cuánto (revisión 40): es cuando uno comprueba que registró lo que creía.
        const saved = describeSavedMovement({
          movementType: form.movementType,
          description: payload.description,
          sourceAmount: payload.sourceAmount,
          destinationAmount: payload.destinationAmount,
          sourceCurrency: sourceAccount?.currencyCode ?? null,
          destinationCurrency: destinationAccount?.currencyCode ?? null,
          formatAmount: formatCurrency,
        });
        showRichToast({
          type: "success",
          title: saved.title,
          subtitle: saved.subtitle ?? undefined,
          onUndo: () => deleteMovement.mutate(created.id),
        });
        setLastMovementAccountId(form.sourceAccountId);
        if (attachments.length > 0 && activeWorkspaceId) {
          backgroundAttachmentSync = () => attachmentSync.syncDraftAttachments(created.id, attachments);
        }
      }
      haptics.success();
      onSuccess?.();
      onClose();
      backgroundAttachmentSync?.();
    } catch (err: unknown) {
      isClosingAfterSubmitRef.current = false;
      haptics.error();
      const message = err instanceof Error ? err.message : String(err);
      // Sesión/token stale (RLS 42501, JWT): el MutationCache ya dispara la
      // recuperación; avisar que reintente en vez de un error críptico de RLS.
      if (!isAuthLikeError(message) && !isAmbiguousTransportError(err instanceof Error ? { message: err.message } : null)) throw err;
      setSubmitError(
        isAuthLikeError(message)
          ? "Tu sesión se actualizó. Vuelve a tocar Guardar."
          : isAmbiguousTransportError(err instanceof Error ? { message: err.message } : null)
            // Decir "no se pudo guardar" sería mentir: con un corte de transporte el servidor
            // pudo haberlo guardado. El detalle ya se refrescó desde el servidor, así que lo
            // honesto es mandar al usuario a mirarlo antes de que lo registre dos veces.
            ? "No pudimos confirmar si se guardó. Revisa el movimiento antes de volver a intentarlo."
            : humanizeError(err),
      );
    } finally {
      submittingRef.current = false;
    }
  }

  function handleClose() {
    const isDirty = isMovementFormDirty({
      form,
      editMovement: isEditing ? editMovement : undefined,
      attachmentsCount: attachments.length,
      attachmentSignature,
      initialAttachmentSignature: initialAttachmentSignatureRef.current,
    });

    if (isDirty) {
      setDiscardVisible(true);
    } else {
      onClose();
    }
  }

  // El titulo viejo mentia: la hoja de detalles tiene seis campos, no dos. Y le faltaban las
  // tildes.
  const submitLoading =
    createMovement.isPending ||
    updateMovement.isPending ||
    createSubscription.isPending ||
    createRecurringIncome.isPending;

  const stepTitle = isEditing
    ? step === 1 ? "Editar movimiento" : "Detalles"
    : step === 1 ? "Nuevo movimiento" : "Detalles";
  const overlayEntranceAnimation = entranceAnimation === "springFade" ? "springFade" : "none";

  const validationFields = {

      sourceAmount: form.movementType === "income" ? { value: form.sourceAmount } : { ...positiveAmountField(form.sourceAmount), reveal: () => setStep(1) },
      destinationAmount: form.movementType === "income" || transferCurrenciesDiffer ? { ...positiveAmountField(form.destinationAmount), reveal: () => setStep(1) } : { value: form.destinationAmount },
      sourceAccountId: form.movementType === "income" ? { value: form.sourceAccountId } : requiredField(form.sourceAccountId, "Elige una cuenta", null, () => setSourceAccountPickerOpen(true)),
      destinationAccountId: form.movementType === "income" || form.movementType === "transfer" ? { ...requiredField(form.destinationAccountId, "Elige el destino", form.movementType === "transfer" && form.sourceAccountId === form.destinationAccountId ? "El destino debe ser diferente del origen" : null, () => setDestinationAccountPickerOpen(true)), reveal: () => setStep(1) } : { value: form.destinationAccountId },
      occurredAt: { ...dateField(form.occurredAt), invalid: dateField(form.occurredAt).invalid ?? (form.movementType === "expense" && form.status === "posted" && form.occurredAt > todayPeru() ? "Un gasto no puede tener fecha futura" : null), open: () => { setStep(2); setDateTimeOpen(true); }, reveal: () => setStep(2) },
      split: { value: splitLines, invalid: splitLines ? validateSplit(splitLines, (form.movementType === "income" ? destinationAmountNum : sourceAmountNum) ?? 0).error : null, reveal: () => setStep(2) },
      transferRate: { ...optionalNumberField(fx.transferRateInput, { positive: true, kind: "rate" }), missing: transferCurrenciesDiffer && !fx.transferRateInput.trim() && !fx.transferBaseFxSuggestion ? "Ingresa el tipo de cambio" : null, reveal: () => setStep(1) },
      description: { value: form.description, reveal: () => setStep(2) },
      notes: { value: form.notes, reveal: () => setStep(2) },
      categoryId: { value: form.categoryId, reveal: () => setStep(2) },
      spendTypeId: { value: form.spendTypeId, reveal: () => setStep(2) },
      counterpartyId: { value: form.counterpartyId, reveal: () => setStep(2) },
  };

  return (
    <FormFeedbackProvider resetKey={editMovement?.id} visible={visible} busy={submitLoading} onSubmit={handleSubmit} fields={validationFields}>

    <>
    <BottomSheet
      visible={visible}
      onClose={handleClose}
      entranceAnimation={entranceAnimation}
      title={stepTitle}
      snapHeight={0.85}
      scrollRef={sheetScrollRef}
      /* Regla 3 de la plantilla: barra fija al pie. Antes el botón solo aparecía al
         desplazarse hasta el final, así que en la primera pantalla no había ninguno. */
      footer={<FormSubmitBar label={isEditing ? "Actualizar" : "Guardar"} onSubmit={handleSubmit} loading={submitLoading} error={submitError} onMore={step === 1 ? () => setStep(2) : undefined}>
        {step === 2 ? <Button label="Atrás" variant="ghost" onPress={goBack} /> : null}
      </FormSubmitBar>}
      // Dentro del sheet y no como hermano: iOS solo presenta un Modal a la vez y el diálogo
      // no llegaba a aparecer, dejando el formulario sin poder cerrarse (reportado 2026-08-13).
      overlay={
        <>
        {/* Las hojas van primero: los selectores que se abren DESDE ellas se pintan después y
            quedan por encima.

            Y van AQUÍ y no dentro del paso: `InlineFormSheet` se posiciona en absoluto, así que
            metida en el scroll del formulario se ancla al contenido en vez de a la pantalla. Se
            veía como una hoja a medio subir, con las filas del formulario asomando por debajo y
            sin poder desplazarse a su propia cabecera (reportado el 2026-09-10). */}
        {splitLines ? (
          <SplitCategoriesSheet
            visible={splitSheetOpen}
            entranceAnimation={overlayEntranceAnimation}
            onClose={() => setSplitSheetOpen(false)}
            lines={splitLines}
            onChangeLines={setSplitLines}
            categories={categoriesForPicker}
            totalAmount={form.movementType === "income" ? destinationAmountNum : sourceAmountNum}
            currencyCode={sourceAccount?.currencyCode ?? baseCurrency}
            movementLabel={form.description.trim() || buildDescription()}
            movementType={form.movementType === "income" ? "income" : "expense"}
            spendTypes={spendTypes}
          />
        ) : null}
        <DateTimeSheet
          visible={dateTimeOpen}
          entranceAnimation={overlayEntranceAnimation}
          date={form.occurredAt}
          time={form.occurredTime}
          onBack={() => setDateTimeOpen(false)}
          onConfirm={({ date, time }) => {
            patch({ occurredAt: date, ...(time ? { occurredTime: time } : {}) });
            setDateTimeOpen(false);
          }}
        />
        <SearchableSelectSheet
          inline
          visible={categoryPickerOpen}
          entranceAnimation={overlayEntranceAnimation}
          title="Categoría"
          options={[
            { value: null as number | null, label: "Sin asignar" },
            ...categoriesForPicker.map((c) => ({ value: c.id as number | null, label: c.name })),
          ]}
          value={form.categoryId}
          onChange={(id) => patch({ categoryId: id })}
          onClose={() => setCategoryPickerOpen(false)}
        />
        <SearchableSelectSheet
          inline
          visible={spendTypePickerOpen}
          entranceAnimation={overlayEntranceAnimation}
          title="Tipo de gasto"
          options={[
            {
              value: null as number | null,
              /* `null` no es "ninguno": es "el de su categoría". Guardar el defecto copiado
                 congelaría el historial —cambiar el defecto de Alimentación no arreglaría los
                 movimientos viejos— y por eso solo se guarda lo que el usuario cambia a mano. */
              label: inheritedSpendType ? `Como su categoría (${inheritedSpendType.name})` : "Sin tipo",
            },
            ...spendTypes.map((type) => ({ value: type.id as number | null, label: type.name })),
          ]}
          value={form.spendTypeId}
          onChange={(id) => patch({ spendTypeId: id })}
          onClose={() => setSpendTypePickerOpen(false)}
        />
        <SearchableSelectSheet
          inline
          visible={counterpartyPickerOpen}
          entranceAnimation={overlayEntranceAnimation}
          title="Contraparte"
          options={[
            { value: null as number | null, label: "Ninguna" },
            ...counterpartiesSorted.map((cp) => ({ value: cp.id as number | null, label: cp.name })),
          ]}
          value={form.counterpartyId}
          onChange={(id) => patch({ counterpartyId: id })}
          onClose={() => setCounterpartyPickerOpen(false)}
        />
        <SearchableSelectSheet
          inline
          visible={sourceAccountPickerOpen}
          entranceAnimation={overlayEntranceAnimation}
          title={form.movementType === "transfer" ? "Sale de" : "Cuenta"}
          options={activeAccountsSorted.map((a) => ({ value: a.id as number | null, label: a.name }))}
          value={form.sourceAccountId}
          onChange={(id) => {
            if (id === null) return;
            if (form.movementType === "transfer") fx.setTransferDestinationEdited(false);
            patch({ sourceAccountId: id });
          }}
          onClose={() => setSourceAccountPickerOpen(false)}
        />
        <SearchableSelectSheet
          inline
          visible={destinationAccountPickerOpen}
          entranceAnimation={overlayEntranceAnimation}
          title={form.movementType === "transfer" ? "Entra a" : "Cuenta"}
          options={destinationAccountsSorted.map((a) => ({ value: a.id as number | null, label: a.name }))}
          value={form.destinationAccountId}
          onChange={(id) => {
            if (id === null) return;
            if (form.movementType === "transfer") fx.setTransferDestinationEdited(false);
            patch({ destinationAccountId: id });
          }}
          onClose={() => setDestinationAccountPickerOpen(false)}
        />
        <ConfirmDialog
          inline
          visible={discardVisible}
          entranceAnimation={entranceAnimation === "springFade" ? "springFade" : "fade"}
          title="¿Descartar cambios?"
          body="Los datos ingresados se perderán."
          confirmLabel="Descartar"
          cancelLabel="Continuar editando"
          onCancel={() => setDiscardVisible(false)}
          onConfirm={() => { setDiscardVisible(false); onClose(); }}
        />
        </>
      }
    >
      <OfflineNotice
        when={isEditing && isLinkedMovement(editMovement)}
        message="Este movimiento está ligado a un pago, una llegada de ingreso o una suscripción. Editarlo o borrarlo necesita internet."
      />
      {/* Step indicator · hidden when editing */}
      {!isEditing ? (
        <View
          style={styles.stepRow}
          accessibilityRole="progressbar"
          accessibilityLabel={`Paso ${step} de 2: ${stepTitle}`}
          accessibilityValue={{ min: 1, max: 2, now: step }}
        >
          {STEP_LABELS.map(({ step: s, label }) => (
            <View key={s} style={styles.stepItem}>
              {/* La regla marca el AVANCE (los pasos ya pisados); la etiqueta marca DONDE
                  estas. Son dos preguntas distintas y por eso van en dos canales. */}
              <View style={[styles.stepRule, step >= s && styles.stepRuleActive]} />
              <Text
                style={[styles.stepLabel, step === s && styles.stepLabelActive]}
                numberOfLines={1}
              >
                {s} · {s === 2 && step === 2 ? "Detalles" : label}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {/* -- PASO 1: tipo, monto, cuenta y estado -- */}
      {step === 1 ? (
        <StepAccountsAndAmounts
          movementType={form.movementType}
          status={form.status}
          onChangeType={(type) => {
            fx.setTransferDestinationEdited(false);
            patch({ movementType: type });
            if (type === "transfer") applyTransferDefaultsIfEmpty();
          }}
          onChangeStatus={(status) => patch({ status })}
          isEditing={isEditing}
          sourceAmount={form.sourceAmount}
          destinationAmount={form.destinationAmount}
          onChangeSourceAmount={(v) => patch({ sourceAmount: v })}
          onChangeDestinationAmount={(v) => patch({ destinationAmount: v })}
          onChangeTransferDestinationAmount={(v) => {
            fx.setTransferDestinationEdited(true);
            patch({ destinationAmount: v });
          }}
          sourceAccount={sourceAccount}
          destinationAccount={destinationAccount}
          onOpenSourceAccount={() => setSourceAccountPickerOpen(true)}
          onOpenDestinationAccount={() => setDestinationAccountPickerOpen(true)}
          transferCurrenciesDiffer={transferCurrenciesDiffer}
          transferRateInput={fx.transferRateInput}
          onChangeTransferRate={fx.onChangeTransferRate}
          effectiveTransferFxSuggestion={fx.effectiveTransferFxSuggestion}
          transferBaseFxSuggestion={fx.transferBaseFxSuggestion}
          transferInverseFxLabel={fx.transferInverseFxLabel}
          transferDestinationEdited={fx.transferDestinationEdited}
          syncExchangeRateIsPending={fx.syncExchangeRateIsPending}
          transferRateError={Boolean(fx.transferRateError)}
          projectedSourceBalance={projectedSourceBalance}
          revertedOriginalSourceBalance={revertedOriginalSourceBalance}
          projectedDestBalance={projectedDestBalance}
          revertedOriginalDestBalance={revertedOriginalDestBalance}
          originalSourceAccount={originalSourceAccount}
          originalDestinationAccount={originalDestinationAccount}
          baseCurrencyCode={baseCurrency}
          errors={errors}
          warnings={warnings}
        />
      ) : null}

      {/* La puerta a lo opcional va al final del contenido y ENCIMA del botón, como en los
          otros seis formularios.
          Estaba debajo del botón: cuando se dibujó, el botón vivía al final del scroll y
          ponerla arriba dejaba leer "detalles primero, guardar después". Con la barra anclada
          esa razón caducó — el botón ya no forma parte del scroll—, y debajo del botón la fila
          decía lo contrario de lo que hace: ahí se lee como algo posterior a guardar, cuando
          son campos que se llenan antes. */}
      {step === 1 ? (
        <FormOptionRow
          label={form.movementType === "transfer"
            ? "Añadir nota o comprobante"
            : "Añadir categoría, nota o comprobante"}
          value=""
          placeholder=""
          onPress={goNext}
        />
      ) : null}

      {/* -- PASO 2: detalles, todos opcionales -- */}
      {step === 2 ? (() => {
        const catSuggestion = catSuggestionId !== null
          ? categoriesForPicker.find((c) => c.id === catSuggestionId) ?? null
          : null;
        const cpSuggestion = cpSuggestionId !== null
          ? counterpartiesSorted.find((c) => c.id === cpSuggestionId) ?? null
          : null;
        const counterpartySuggestionToShow: CounterpartySuggestionResult | null = aiCounterpartySuggestion ?? (
          cpSuggestion
            ? {
              type: "existing_counterparty",
              counterpartyId: cpSuggestion.id,
              counterpartyName: cpSuggestion.name,
              newCounterpartyName: null,
              counterpartyType: cpSuggestion.type,
              confidence: 0.62,
              reasons: ["normalmente usas esta contraparte con esa categoría"],
              source: "local",
            }
            : null
        );
        const accountSuggestion = accountSuggestionId !== null
          ? activeAccountsSorted.find((account) => account.id === accountSuggestionId) ?? null
          : null;
        const categorySuggestionToShow = bestCategorySuggestion ?? (
          catSuggestion
            ? {
              categoryId: catSuggestion.id,
              categoryName: catSuggestion.name,
              confidence: 0.62,
              reasons: ["patrón repetido en tu historial"],
            }
            : null
        );
        const splitUiEnabled = isEditing
          ? form.movementType !== "transfer" && linkedEventId == null && !hasSplitGroup(editMovement?.metadata)
          : true;
        return (
          <StepDetails
            scrollRef={sheetScrollRef}
            attachmentSheetEntranceAnimation={entranceAnimation}
            splitLines={splitUiEnabled ? splitLines : null}
            onChangeSplitLines={splitUiEnabled && form.movementType !== "transfer" ? setSplitLines : undefined}
            splitTotalAmount={form.movementType === "income" ? destinationAmountNum : sourceAmountNum}
            splitCurrencyCode={sourceAccount?.currencyCode ?? baseCurrency}
            splitMovementLabel={form.description.trim() || buildDescription()}
            splitMovementType={form.movementType === "income" ? "income" : "expense"}
            splitSheetOpen={splitSheetOpen}
            onSplitSheetOpenChange={setSplitSheetOpen}
            onOpenDateTime={() => setDateTimeOpen(true)}
            isEditing={isEditing}
            descriptionRef={descriptionRef}
            notesRef={notesRef}
            description={form.description}
            onChangeDescription={(v) => {
              if (v !== cleanupAppliedText) setCleanupAppliedText(null);
              patch({ description: v });
            }}
            notes={form.notes}
            onChangeNotes={(v) => patch({ notes: v })}
            movementRisk={movementRisk}
            budgetImpact={budgetImpact}
            descriptionCleanup={descriptionCleanup}
            onApplyDescriptionCleanup={(cleaned) => {
              setCleanupAppliedText(cleaned);
              patch({ description: cleaned });
            }}
            categoriesForPicker={categoriesForPicker}
            categoryId={form.categoryId}
            onSelectCategory={selectCategoryManually}
            spendTypeName={shownSpendType?.name ?? null}
            spendTypeIsInherited={form.spendTypeId == null && inheritedSpendType != null}
            showSpendTypeRow={form.movementType === "expense" && spendTypes.length > 0}
            onOpenSpendType={() => setSpendTypePickerOpen(true)}
            categorySuggestionToShow={categorySuggestionToShow}
            categorySuggestionLoading={aiCategorySuggestionLoading && !categorySuggestionToShow}
            onApplyCategorySuggestion={(sug) => void applyCategorySuggestion(sug)}
            counterpartiesSorted={counterpartiesSorted}
            counterpartyId={form.counterpartyId}
            onSelectCounterparty={(id) => patch({ counterpartyId: id })}
            counterpartySuggestionToShow={counterpartySuggestionToShow}
            counterpartySuggestionLoading={
              aiCounterpartySuggestionLoading && !counterpartySuggestionToShow
            }
            onApplyCounterpartySuggestion={(sug) => void applyCounterpartySuggestion(sug)}
            recurringAlreadyLinked={Boolean(linkedSubscriptionId || linkedRecurringIncomeId)}
            recurringSuggestion={recurringSuggestion}
            onApplyRecurringSuggestion={(sug) => void applyRecurringSuggestion(sug)}
            accountSuggestion={accountSuggestion}
            movementType={form.movementType}
            onPickSuggestedAccount={(account) => {
              if (form.movementType === "income") patch({ destinationAccountId: account.id });
              else patch({ sourceAccountId: account.id });
            }}
            occurredAt={form.occurredAt}
            onChangeOccurredAt={(v) => patch({ occurredAt: v })}
            occurredTime={form.occurredTime}
            onChangeOccurredTime={(v) => patch({ occurredTime: v })}
            warnings={warnings}
            attachments={attachments}
            onChangeAttachments={setAttachments}
            savedMovementId={savedMovementId}
            isHydratingExistingAttachments={editMovementAttachmentsLoading}
            onRetryExistingAttachments={editMovementAttachmentsError ? () => { void reloadMovementAttachments(); } : undefined}
            onOpenCategory={() => setCategoryPickerOpen(true)}
            onOpenCounterparty={() => setCounterpartyPickerOpen(true)}
            submitError={submitError}
            submitLoading={createMovement.isPending || updateMovement.isPending || createSubscription.isPending || createRecurringIncome.isPending}
            onBack={goBack}
            onSubmit={handleSubmit}
          />
        );
      })() : null}
    </BottomSheet>
    </>
    </FormFeedbackProvider>
  );
}

// -- Sub-components ------------------------------------------------------------

// --- Styles -------------------------------------------------------------------
// Dos pasos, y el segundo dice en el propio indicador que es opcional: asi no hace falta
// repetir "(opcional)" en cada uno de sus campos, con dos formatos distintos ademas.
const STEP_LABELS: { step: Step; label: string }[] = [
  { step: 1, label: "Monto" },
  { step: 2, label: "Detalles · opcional" },
];

const OLD_STEP_LABELS: { step: Step; label: string }[] = [
  { step: 1, label: "Tipo" },
  { step: 2, label: "Montos" },
  { step: 3, label: "Detalles" },
];

const styles = StyleSheet.create({
  submitBar: {
    gap: SPACING.xs,
    paddingHorizontal: SPACING.xl,
    paddingTop: SPACING.md,
    backgroundColor: SURFACE.sheet,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: SURFACE.separator,
  },
  submitRow: {
    flexDirection: "row",
    gap: SPACING.sm,
  },
  btnBack: { flex: 1 },
  btnSubmit: { flex: 2 },
  stepRow: {
    flexDirection: "row",
    gap: SPACING.sm,
    marginBottom: SPACING.lg,
  },
  stepItem: {
    flex: 1,
    gap: 6,
  },
  stepRule: {
    height: 2,
    borderRadius: RADIUS.full,
    backgroundColor: SURFACE.inputBorder,
  },
  stepRuleActive: {
    // Hueso, como el resto de acciones: el avance no es un exito ni un ingreso, y en verde
    // competia con los colores que ya significan plata. Y sin resplandor.
    backgroundColor: COLORS.action,
  },
  stepLabel: {
    fontFamily: FONT_FAMILY.bodyMedium,
    fontSize: FONT_SIZE.xs,
    color: COLORS.textDisabled,
  },
  stepLabelActive: {
    color: COLORS.ink,
  },
});
