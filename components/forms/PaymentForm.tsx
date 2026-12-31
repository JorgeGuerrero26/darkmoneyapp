import { capitalizeFirst } from "@jorgeguerrero26/darkcompany-core";
import { OfflineNotice } from "../ui/OfflineNotice";
import { FormFeedbackProvider, FormSubmitBar } from "../ui/FormFeedback";
import { positiveAmountField, parseFormAmountInput, dateField, selectedAccountField } from "../../lib/form-field-rules";
import { useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { ArrowRight, Info } from "lucide-react-native";
import { format, parseISO } from "date-fns";
import { es } from "date-fns/locale";
import { useQueryClient } from "@tanstack/react-query";

import { useWorkspace } from "../../lib/workspace-context";
import { mirrorObligationEventAttachmentsToMovement, promoteDraftAttachmentsToEvent } from "../../lib/entity-attachments";
import { todayPeru } from "../../lib/date";
import { useAuth } from "../../lib/auth-context";

import { useToast } from "../../hooks/useToast";
import { useHaptics } from "../../hooks/useHaptics";
import { useUiStore } from "../../store/ui-store";
import { useWorkspaceSnapshotQuery } from "../../services/queries/workspace-data";
import { useCreateObligationPaymentMutation, useObligationEventsQuery, useUpdateObligationEventMutation } from "../../services/queries/obligations";
import { useMovementQuery } from "../../services/queries/movements";
import { useObligationEventAttachmentsQuery } from "../../services/queries/attachments";
import { obligationViewerActsAsCollector } from "../../lib/obligation-viewer-labels";
import type { ObligationEventSummary, ObligationSummary, SharedObligationSummary } from "../../types/domain";
import { AttachmentPicker, type Attachment } from "../domain/AttachmentPicker";
import { BottomSheet } from "../ui/BottomSheet";

import { ConfirmDialog } from "../ui/ConfirmDialog";
import { CurrencyInput } from "../ui/CurrencyInput";
import { formatCurrency } from "../ui/AmountDisplay";
import { describeOverpayment } from "../../features/obligations/lib/settlement";
import { coverPlan, describeCoverage, nextUncoveredPayment, parsePaymentPlan, type ActualPayment } from "../../features/obligations/lib/payment-plan";
import { sortByName } from "../../lib/sort-locale";
import { COLORS, FONT_FAMILY, FONT_SIZE, RADIUS, SPACING, SURFACE } from "../../constants/theme";
import { TextField } from "../ui/TextField";
import { FormDateRow } from "../ui/FormDateRow";
import { FormOptionRow } from "../ui/FormOptionRow";
import { SearchableSelectSheet } from "../ui/SearchableSelectSheet";

type Props = {
  visible: boolean;
  onClose: () => void;
  onSuccess?: () => void;
  obligation: ObligationSummary | SharedObligationSummary | null;
  /** Presente cuando se edita un evento existente en lugar de crear uno nuevo */
  editEvent?: ObligationEventSummary;
};

/** "Nov 2026" — el mes de la cuota, como se lee en el plan. */
function capitalizeMonth(isoDate: string) {
  const date = parseISO(isoDate);
  if (Number.isNaN(date.getTime())) return isoDate;
  const label = format(date, "LLL yyyy", { locale: es });
  return capitalizeFirst(label);
}

export function PaymentForm({ visible, onClose, onSuccess, obligation, editEvent }: Props) {
  const { activeWorkspaceId } = useWorkspace();
  const { profile } = useAuth();
  const { showToast, showErrorToast } = useToast();
  const haptics = useHaptics();
  const { showActivityNotice, dismissActivityNotice } = useUiStore();
  const queryClient = useQueryClient();
  const paymentWorkspaceId = obligation?.workspaceId ?? activeWorkspaceId ?? null;
  const createPaymentMutation = useCreateObligationPaymentMutation(paymentWorkspaceId);
  const updateEventMutation = useUpdateObligationEventMutation();
  const { data: snapshot } = useWorkspaceSnapshotQuery(profile, activeWorkspaceId);
  const { data: liveEvents = [] } = useObligationEventsQuery(obligation?.id, visible && Boolean(obligation));
  const { data: linkedMovement } = useMovementQuery(
    visible && Boolean(editEvent?.movementId) ? editEvent?.movementId ?? null : null,
  );
  const {
    data: editEventAttachments = [],
    isLoading: editEventAttachmentsLoading,
    isError: editEventAttachmentsError,
    refetch: reloadEventAttachments,
  } = useObligationEventAttachmentsQuery(
    visible && editEvent ? paymentWorkspaceId : null,
    visible && editEvent ? editEvent.id : null,
  );
  const isEditMode = Boolean(editEvent);
  const scrollRef = useRef<ScrollView>(null);
  const amountRef = useRef<TextInput>(null);
  const accountSectionYRef = useRef(0);
  const attachmentsHydratedRef = useRef<string | null>(null);
  const linkedMovementHydratedRef = useRef<string | null>(null);
  const lastMirroredAttachmentSignatureRef = useRef<string | null>(null);
  const initialAttachmentSignatureRef = useRef("::ready");
  const latestObligation = useMemo(() => {
    if (!obligation) return null;
    return snapshot?.obligations?.find((item) => item.id === obligation.id) ?? obligation;
  }, [snapshot?.obligations, obligation]);

  const today = todayPeru();
  const [amount, setAmount] = useState("");
  const [paymentDate, setPaymentDate] = useState(today);
  const [accountPickerOpen, setAccountPickerOpen] = useState(false);
  const [accountId, setAccountId] = useState<number | null>(null);
  const [createMovement, setCreateMovement] = useState(true);
  const [installmentNo, setInstallmentNo] = useState("");
  const [description, setDescription] = useState("");
  const [notes, setNotes] = useState("");
  const [amountError, setAmountError] = useState("");
  const [accountError, setAccountError] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [showDiscard, setShowDiscard] = useState(false);
  const [attachments, setAttachments] = useState<Attachment[]>([]);

  const initialRef = useRef({
    amount: "",
    installmentNo: "",
    description: "",
    notes: "",
    createMovement: true,
    accountId: null as number | null,
  });
  const lastSuggestedInstallmentNoRef = useRef("");
  /**
   * Ya no se numera. El campo venía con un 8 precargado en una cuenta que registra seis pagos, y
   * numerar cuotas exige que existan cuotas: acá se paga 330, 580, 30, 350, 450 y 690. Al editar
   * un evento viejo su número se conserva, para no borrar lo que alguien escribió.
   */
  const suggestedInstallmentNo = "";

  const attachmentSignature = useMemo(() => {
    const persisted = attachments
      .filter((attachment) => attachment.storagePath)
      .map((attachment) => attachment.storagePath as string)
      .sort()
      .join("|");
    return `${persisted}::${attachments.some((attachment) => attachment.isUploading) ? "uploading" : "ready"}`;
  }, [attachments]);

  useEffect(() => {
    if (!visible || !obligation) return;
    attachmentsHydratedRef.current = null;
    linkedMovementHydratedRef.current = null;
    lastMirroredAttachmentSignatureRef.current = null;
    if (editEvent) {
      const initInstallment = editEvent.installmentNo != null ? String(editEvent.installmentNo) : "";
      setAmount(String(editEvent.amount));
      setPaymentDate(editEvent.eventDate);
      setInstallmentNo(initInstallment);
      setDescription(editEvent.description ?? "");
      setNotes(editEvent.notes ?? "");
      setCreateMovement(Boolean(editEvent.movementId));
      setAccountId(null);
      setAmountError("");
      setAccountError("");
      setSubmitError("");
      initialRef.current = {
        amount: String(editEvent.amount),
        installmentNo: initInstallment,
        description: editEvent.description ?? "",
        notes: editEvent.notes ?? "",
        createMovement: Boolean(editEvent.movementId),
        accountId: null,
      };
      lastSuggestedInstallmentNoRef.current = initInstallment;
      initialAttachmentSignatureRef.current = "::ready";
      setAttachments([]);
    } else {
      setAmount("");
      setPaymentDate(today);
      setAccountId(obligation.settlementAccountId ?? null);
      setCreateMovement(true);
      setInstallmentNo(suggestedInstallmentNo);
      setDescription("");
      setNotes("");
      setAmountError("");
      setAccountError("");
      setSubmitError("");
      initialRef.current = {
        amount: "",
        installmentNo: suggestedInstallmentNo,
        description: "",
        notes: "",
        createMovement: true,
        accountId: obligation.settlementAccountId ?? null,
      };
      lastSuggestedInstallmentNoRef.current = suggestedInstallmentNo;
      initialAttachmentSignatureRef.current = "::ready";
      setAttachments([]);
    }
  }, [visible, obligation, editEvent, today]);

  useEffect(() => {
    if (!visible || !obligation || editEvent) return;
    setInstallmentNo((current) => {
      if (!current || current === lastSuggestedInstallmentNoRef.current) {
        lastSuggestedInstallmentNoRef.current = suggestedInstallmentNo;
        return suggestedInstallmentNo;
      }
      return current;
    });
  }, [visible, obligation, editEvent, suggestedInstallmentNo]);

  useEffect(() => {
    if (!visible || !isEditMode || !editEvent || editEventAttachmentsLoading) return;
    const sourceKey = `${editEvent.id}:${editEventAttachments.map((attachment) => attachment.filePath).join("|")}`;
    if (attachmentsHydratedRef.current === sourceKey) return;

    const hydratedAttachments = editEventAttachments.map((attachment) => ({
      uri: attachment.signedUrl,
      storagePath: attachment.filePath,
      isUploading: false,
    }));
    attachmentsHydratedRef.current = sourceKey;
    initialAttachmentSignatureRef.current = `${hydratedAttachments
      .map((attachment) => attachment.storagePath ?? "")
      .sort()
      .join("|")}::ready`;
    lastMirroredAttachmentSignatureRef.current = `${hydratedAttachments
      .map((attachment) => attachment.storagePath ?? "")
      .sort()
      .join("|")}::ready`;
    setAttachments(hydratedAttachments);
  }, [editEvent, editEventAttachments, editEventAttachmentsLoading, isEditMode, visible]);

  useEffect(() => {
    if (!visible || !isEditMode || !editEvent) return;
    const linkedAccountId =
      linkedMovement?.sourceAccountId ?? linkedMovement?.destinationAccountId ?? null;
    const sourceKey = `${editEvent.id}:${editEvent.movementId ?? "none"}:${linkedAccountId ?? "none"}`;
    if (linkedMovementHydratedRef.current === sourceKey) return;
    linkedMovementHydratedRef.current = sourceKey;

    const hasLinkedMovement = Boolean(editEvent.movementId);
    setCreateMovement(hasLinkedMovement);
    setAccountId(linkedAccountId);
    initialRef.current = {
      amount: String(editEvent.amount),
      installmentNo: editEvent.installmentNo != null ? String(editEvent.installmentNo) : "",
      description: editEvent.description ?? "",
      notes: editEvent.notes ?? "",
      createMovement: hasLinkedMovement,
      accountId: linkedAccountId,
    };
  }, [editEvent, isEditMode, linkedMovement, visible]);

  useEffect(() => {
    if (
      !visible ||
      !isEditMode ||
      !editEvent ||
      !editEvent.movementId ||
      !paymentWorkspaceId ||
      editEventAttachmentsLoading ||
      attachments.some((attachment) => attachment.isUploading)
    ) {
      return;
    }
    if (attachmentSignature === lastMirroredAttachmentSignatureRef.current) return;

    lastMirroredAttachmentSignatureRef.current = attachmentSignature;
    void mirrorObligationEventAttachmentsToMovement({
      workspaceId: paymentWorkspaceId,
      eventId: editEvent.id,
      movementId: editEvent.movementId,
    })
      .then(() => {
        void queryClient.invalidateQueries({
          queryKey: ["movement-attachments", paymentWorkspaceId, editEvent.movementId],
        });
      })
      .catch((error) => {
        lastMirroredAttachmentSignatureRef.current = null;
        showErrorToast("El comprobante no se copió al movimiento", error);
      });
  }, [
    attachmentSignature,
    attachments,
    editEvent,
    editEventAttachmentsLoading,
    isEditMode,
    paymentWorkspaceId,
    queryClient,
    showToast,
    visible,
  ]);

  const isSharedViewer =
    obligation != null &&
    "viewerMode" in obligation &&
    (obligation as SharedObligationSummary).viewerMode === "shared_viewer";
  const actsAsCollector =
    obligation != null && obligationViewerActsAsCollector(obligation.direction, isSharedViewer);
  const actionTitle = isEditMode
    ? (actsAsCollector ? "Editar cobro" : "Editar pago")
    : (actsAsCollector ? "Registrar cobro" : "Registrar pago");
  const paymentWord = actsAsCollector ? "cobro" : "pago";
  const movementDesc = actsAsCollector
    ? "Aparece como ingreso en tus movimientos"
    : "Aparece como gasto en tus movimientos";
  /**
   * "Cuenta de abono" y "registra también un ingreso en tu contabilidad" son palabras de libro
   * mayor. La fila dice a dónde va la plata y el interruptor, qué vas a ver después.
   */
  const accountLabel = actsAsCollector ? "Entra a" : "Sale de";
  const movementToggleTitle = actsAsCollector ? "Sumar a esa cuenta" : "Restar de esa cuenta";
  const amountQuestion = actsAsCollector ? "Cuánto te pagó" : "Cuánto le pagaste";
  const owedNowLabel = actsAsCollector ? "Le faltaba" : "Le debías";
  const owedNextLabel = actsAsCollector ? "Le faltará" : "Le deberás";
  const discardBody = actsAsCollector
    ? "Se perderán los datos del cobro."
    : "Se perderán los datos del pago.";

  function handleClose() {
    const i = initialRef.current;
    const isDirty =
      amount.trim() !== i.amount ||
      description.trim() !== i.description ||
      notes.trim() !== i.notes ||
      installmentNo !== i.installmentNo ||
      createMovement !== i.createMovement ||
      accountId !== i.accountId ||
      attachmentSignature !== initialAttachmentSignatureRef.current;
    if (isDirty) {
      setShowDiscard(true);
    } else {
      onClose();
    }
  }

  const submittingRef = useRef(false);

  async function handleSubmit() {
    if (submittingRef.current) return; // guard anti-doble-tap: evita PAGOS duplicados
    setAmountError("");
    setAccountError("");
    setSubmitError("");
    const parsed = (parseFormAmountInput(amount) ?? Number.NaN);
    if (!amount || isNaN(parsed) || parsed <= 0) {
      haptics.error();
      setAmountError("Ingresa un monto válido");
      scrollRef.current?.scrollTo({ y: 0, animated: true });
      setTimeout(() => amountRef.current?.focus(), 250);
      return;
    }
    /* El límite lo impone el trigger de la base, que cubre también las solicitudes aceptadas y
       los cobros que registra el otro usuario desde su teléfono. Aquí se dice antes, para no
       llevar a nadie hasta el botón y devolverle un error del servidor.

       Al EDITAR, el saldo pendiente ya descuenta el importe actual del evento, así que se le
       suma de vuelta: sin eso, cambiar 300 por 310 en el único pago de una deuda saldada se
       leería como sobrepago cuando en realidad solo caben 10 más. */
    if (obligation) {
      const headroom =
        pendingAmount + (isEditMode && editEvent?.eventType === "payment" ? editEvent.amount : 0);
      const overpayment = describeOverpayment({
        amount: parsed,
        pendingAmount: headroom,
        formatAmount: (value) => formatCurrency(value, obligation.currencyCode),
        noun: actsAsCollector ? "cobro" : "pago",
      });
      if (overpayment) {
        haptics.error();
        setAmountError(overpayment);
        scrollRef.current?.scrollTo({ y: 0, animated: true });
        setTimeout(() => amountRef.current?.focus(), 250);
        return;
      }
    }
    if (createMovement && activeAccounts.length > 0 && accountId == null) {
      haptics.error();
      setAccountError("Selecciona una cuenta o desactiva la creación del movimiento");
      scrollRef.current?.scrollTo({ y: Math.max(0, accountSectionYRef.current - 24), animated: true });
      return;
    }
    if (!obligation) return;

    submittingRef.current = true;
    try {
      let backgroundAttachmentSync: (() => void) | null = null;
      let createdPaymentResult: { id: number; movementId: number | null; workspaceId: number } | null = null;
      if (isEditMode && editEvent) {
        const updated = await updateEventMutation.mutateAsync({
          eventId: editEvent.id,
          obligationId: obligation.id,
          amount: parsed,
          eventDate: paymentDate,
          installmentNo: installmentNo ? parseInt(installmentNo) : null,
          description: description.trim() || null,
          notes: notes.trim() || null,
          movementId: editEvent.movementId ?? null,
          accountId: createMovement ? accountId : null,
          createMovement,
          direction: obligation.direction,
          eventType: editEvent.eventType,
          currencyCode: obligation.currencyCode,
          obligationTitle: obligation.title,
        });
        createdPaymentResult = {
          id: editEvent.id,
          movementId: updated.movementId ?? null,
          workspaceId: updated.workspaceId,
        };
        showToast(actsAsCollector ? "Cobro actualizado" : "Pago actualizado", "warning");
      } else {
        const created = await createPaymentMutation.mutateAsync({
          obligationId: obligation.id,
          amount: parsed,
          paymentDate,
          accountId: createMovement ? accountId : null,
          installmentNo: installmentNo ? parseInt(installmentNo) : null,
          description: description.trim() || null,
          notes: notes.trim() || null,
          createMovement,
          direction: obligation.direction,
          hasAttachments: attachments.length > 0,
        });
        createdPaymentResult = created;
        showToast(actsAsCollector ? "Cobro registrado" : "Pago registrado", "success");
      }
      const attachmentsChangedFromInitial = attachmentSignature !== initialAttachmentSignatureRef.current;
      if (createdPaymentResult && attachments.length > 0 && (!isEditMode || attachmentsChangedFromInitial)) {
        backgroundAttachmentSync = () => {
          const noticeId = showActivityNotice(
            "Sincronizando comprobantes",
            "Puedes seguir usando la app mientras terminamos de copiar las imágenes del evento.",
          );
          void promoteDraftAttachmentsToEvent({
            attachments,
            workspaceId: createdPaymentResult.workspaceId,
            eventId: createdPaymentResult.id,
            movementId: createdPaymentResult.movementId,
          })
            .then(() => {
              void queryClient.invalidateQueries({
                queryKey: [
                  "entity-attachments",
                  createdPaymentResult.workspaceId,
                  "obligation-event",
                  createdPaymentResult.id,
                ],
              });
              void queryClient.invalidateQueries({
                queryKey: ["entity-attachment-counts", createdPaymentResult.workspaceId, "obligation-event"],
              });
              if (createdPaymentResult.movementId) {
                void queryClient.invalidateQueries({
                  queryKey: ["movement-attachments", createdPaymentResult.workspaceId, createdPaymentResult.movementId],
                });
              }
            })
            .catch((error) => {
              showErrorToast("Los comprobantes no se copiaron", error);
            })
            .finally(() => dismissActivityNotice(noticeId));
        };
      }
      haptics.success();
      onSuccess?.();
      onClose();
      backgroundAttachmentSync?.();
    } catch (err: unknown) {
      haptics.error();
      throw err;
    } finally {
      submittingRef.current = false;
    }
  }

  const activeAccounts = useMemo(
    () => sortByName(snapshot?.accounts.filter((a) => !a.isArchived) ?? []),
    [snapshot?.accounts],
  );
  const pendingAmount = obligation?.pendingAmount ?? 0;
  const currencyCode = obligation?.currencyCode ?? "PEN";
  const selectedAccount = useMemo(
    () => activeAccounts.find((account) => account.id === accountId) ?? null,
    [activeAccounts, accountId],
  );
  const parsedAmount = useMemo(() => {
    const parsed = (parseFormAmountInput(amount) ?? Number.NaN);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }, [amount]);

  /**
   * A qué cuota va este cobro.
   *
   * El campo "N° de cuota" se quitó porque venía con un número puesto que casi nunca acertaba,
   * pero al quitarlo la pantalla dejó de decir a qué pago del acuerdo iba lo que se registra. Se
   * deduce igual que en el detalle —`reconcilePlan` empareja por orden— y se enseña; sigue sin
   * pedirse. Lo que importa es la cuota, no la fecha en que la otra persona pague: si la de
   * setiembre se paga en noviembre, sigue siendo la de setiembre.
   */
  const planRows = useMemo(() => {
    if (!obligation) return null;
    const plan = parsePaymentPlan(obligation.paymentPlan);
    if (!plan) return null;
    const actual: ActualPayment[] = obligation.events
      .filter((event) => event.eventType === "payment")
      // Al editar, su propio importe no cuenta como cubierto: si contara, la cuota que este
      // cobro llenó saldría cerrada y la tarjeta apuntaría a la siguiente.
      .filter((event) => !(isEditMode && editEvent && event.id === editEvent.id))
      .map((event) => ({ amount: event.amount, date: event.eventDate }));
    const rows = coverPlan({
      plan,
      openingPrincipal: obligation.principalAmount,
      currentDebt:
        obligation.currentPrincipalAmount && obligation.currentPrincipalAmount > 0
          ? obligation.currentPrincipalAmount
          : obligation.principalAmount,
      startDate: obligation.startDate,
      payments: actual,
    });
    if (rows.length === 0) return null;
    const next = nextUncoveredPayment(rows);
    return next ? { rows, next, total: rows.length } : null;
  }, [editEvent, isEditMode, obligation]);

  /**
   * Qué va a pasar con el monto que se está escribiendo.
   *
   * Un cobro puede cerrar una cuota y adelantar parte de la siguiente, así que nombrar una sola no
   * basta. Es la misma idea que "Quedará S/ X" del saldo, aplicada a la cuota: escribe el monto y
   * la app le dice dónde cae.
   */
  const coverageNote = useMemo(() => {
    if (!planRows || parsedAmount == null) return null;
    const { settles, overflow, shortfall } = describeCoverage(planRows.rows, parsedAmount);
    if (shortfall > 0) {
      return `Quedarán ${formatCurrency(shortfall, currencyCode)} pendientes de esta cuota`;
    }
    if (settles === 0) return null;
    const closed = settles === 1 ? "Completa esta cuota" : `Completa ${settles} cuotas`;
    return overflow > 0
      ? `${closed} y adelanta ${formatCurrency(overflow, currencyCode)} de la siguiente`
      : settles === 1
        ? "Completa esta cuota exacta"
        : `${closed} exactas`;
  }, [currencyCode, parsedAmount, planRows]);

  const remainingAfter = useMemo(() => {
    if (parsedAmount == null) return null;
    return Math.max(0, pendingAmount - parsedAmount);
  }, [parsedAmount, pendingAmount]);
  const accountDelta = useMemo(() => {
    if (!createMovement || selectedAccount == null || parsedAmount == null) return null;
    return actsAsCollector ? parsedAmount : -parsedAmount;
  }, [actsAsCollector, createMovement, parsedAmount, selectedAccount]);
  const projectedAccountBalance = useMemo(() => {
    if (selectedAccount == null || accountDelta == null) return null;
    return selectedAccount.currentBalance + accountDelta;
  }, [accountDelta, selectedAccount]);

  const validationFields = {

      amount: positiveAmountField(amount, "Ingresa el monto", obligation ? describeOverpayment({ amount: (parseFormAmountInput(amount) ?? Number.NaN), pendingAmount: pendingAmount + (isEditMode && editEvent?.eventType === "payment" ? editEvent.amount : 0), formatAmount: (value) => formatCurrency(value, obligation.currencyCode), noun: actsAsCollector ? "cobro" : "pago" }) : null),
      accountId: { ...selectedAccountField(accountId, activeAccounts, !(createMovement && activeAccounts.length > 0)), serverKeys: ["account_id", "settlement_account_id"] },
      paymentDate: { ...dateField(paymentDate), serverKeys: ["event_date", "occurred_at"] },
      description: { value: description },
      notes: { value: notes },
  };

  return (
    <FormFeedbackProvider resetKey={editEvent?.id ?? obligation?.id} visible={visible} busy={createPaymentMutation.isPending || updateEventMutation.isPending} onSubmit={handleSubmit} fields={validationFields}>

    <>
      <BottomSheet
        visible={visible}
        onClose={handleClose}
        title={actionTitle}
        snapHeight={0.75}
        scrollRef={scrollRef}
        // Dentro del sheet: iOS solo presenta un Modal a la vez y como hermano no aparecía.
        overlay={
          <>
          <SearchableSelectSheet
            inline
            visible={accountPickerOpen}
            title={accountLabel}
            options={activeAccounts.map((acc) => ({ value: acc.id as number | null, label: acc.name }))}
            value={accountId}
            onChange={(id) => { setAccountId(id); setAccountError(""); }}
            onClose={() => setAccountPickerOpen(false)}
          />
          <ConfirmDialog
            inline
            visible={showDiscard}
            title="¿Descartar cambios?"
            body={discardBody}
            confirmLabel="Descartar"
            cancelLabel="Continuar"
            onCancel={() => setShowDiscard(false)}
            onConfirm={() => { setShowDiscard(false); onClose(); }}
          />
          </>
        }
       footer={<FormSubmitBar label={isEditMode ? "Guardar cambios" : actionTitle} onSubmit={handleSubmit} loading={createPaymentMutation.isPending || updateEventMutation.isPending} error={submitError} />}>
      <OfflineNotice
        when={isEditMode}
        message="Editar un pago o un cobro ya registrado necesita internet. Conéctate para guardar los cambios."
      />
      {/* Obligation summary + balance preview — solo en modo crear */}
      {/* El número de cuota se retira: venía precargado con un 8 en una cuenta que registra seis
          pagos, y numerar cuotas exige que existan cuotas — acá se paga 330, 580, 30, 350, 450 y
          690. Si hace falta una referencia, es texto libre, y ya lo hay más abajo. */}
      <View style={styles.field}>
        <Text style={styles.sectionLabel}>{amountQuestion}</Text>
        <CurrencyInput fieldId="amount"
          ref={amountRef}
          value={amount}
          onChangeText={(t) => { setAmount(t); setAmountError(""); }}
          currencyCode={currencyCode}
        />
      </View>

      {/* A qué cuota va, antes que nada: es lo que el usuario no podía saber al registrar, y no
          depende de cuándo le paguen —si la de setiembre se paga en noviembre, sigue siendo la de
          setiembre—. Va también al editar, donde saber qué cuota se está tocando importa igual. */}
      {planRows ? (
        <View style={styles.contextCard}>
          <View style={styles.contextRow}>
            <Text style={styles.contextLabel}>
              Cuota {planRows.next.seq} de {planRows.total}
            </Text>
            <Text style={styles.contextValue}>
              {capitalizeMonth(planRows.next.dueDate)} ·{" "}
              {/* Lo que FALTA, no el importe entero: con la cascada la cuota puede venir a medias
                  de cobros anteriores, y lo que el usuario necesita es el número que la cierra. */}
              {formatCurrency(planRows.next.remaining, currencyCode)}
            </Text>
          </View>
          {planRows.next.covered > 0 ? (
            <Text style={styles.contextHint}>
              Ya tiene {formatCurrency(planRows.next.covered, currencyCode)} de{" "}
              {formatCurrency(planRows.next.amount, currencyCode)}
            </Text>
          ) : null}
          {coverageNote ? <Text style={styles.contextHint}>{coverageNote}</Text> : null}
        </View>
      ) : null}

      {/* La proyección aparece cuando hay algo que proyectar: "Quedará —" con un guion en el
          lugar de la cifra se lee como dato roto, y era lo primero que se veía al abrir. */}
      {obligation && !isEditMode ? (
        <View style={styles.contextCard}>
          <View style={styles.contextRow}>
            <Text style={styles.contextLabel}>{owedNowLabel}</Text>
            <Text style={styles.contextValue}>{formatCurrency(pendingAmount, currencyCode)}</Text>
          </View>
          {remainingAfter !== null ? (
            <View style={styles.contextRow}>
              <Text style={styles.contextLabel}>{owedNextLabel}</Text>
              <Text style={styles.contextValue}>{formatCurrency(remainingAfter, currencyCode)}</Text>
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={styles.group}>
        <FormDateRow fieldId="paymentDate" grouped last label="Cuándo" value={paymentDate} onChange={setPaymentDate} />
      </View>

      {/* Create movement toggle + account selector — solo en modo crear */}
      <>
          <View style={styles.switchRow}>
            <View style={styles.switchInfo}>
              <Text style={styles.switchLabel}>{movementToggleTitle}</Text>
              <Text style={styles.switchDesc}>{movementDesc}</Text>
            </View>
            <Switch
              value={createMovement}
              onValueChange={(value) => {
                setCreateMovement(value);
                if (!value) setAccountError("");
              }}
              trackColor={{ false: COLORS.border, true: COLORS.primary }}
              thumbColor="#FFFFFF"
            />
          </View>
          {createMovement && activeAccounts.length > 0 ? (
            <View onLayout={(event) => { accountSectionYRef.current = event.nativeEvent.layout.y; }}>
              <View style={[styles.group, accountError ? styles.pillWrapError : null]}>
                <FormOptionRow fieldId="accountId"
                  grouped
                  last
                  label={accountLabel}
                  value={selectedAccount?.name ?? null}
                  placeholder="Elegir cuenta"
                  onPress={() => setAccountPickerOpen(true)}
                />
              </View>

              {selectedAccount && projectedAccountBalance != null ? (
                <View style={styles.accountProjectionCard}>
                  <Text style={styles.accountProjectionTitle}>Así quedará {selectedAccount.name}</Text>
                  <View style={styles.accountProjectionRow}>
                    <Text style={styles.accountProjectionLabel}>Saldo actual</Text>
                    <Text style={styles.accountProjectionValue}>
                      {formatCurrency(selectedAccount.currentBalance, selectedAccount.currencyCode)}
                    </Text>
                  </View>
                  <View style={styles.accountProjectionRow}>
                    <Text style={styles.accountProjectionLabel}>Movimiento</Text>
                    <Text
                      style={[
                        styles.accountProjectionValue,
                        accountDelta != null && accountDelta >= 0
                          ? styles.accountProjectionPositive
                          : styles.accountProjectionNegative,
                      ]}
                    >
                      {accountDelta != null && accountDelta >= 0 ? "+" : "-"}
                      {formatCurrency(Math.abs(accountDelta ?? 0), selectedAccount.currencyCode)}
                    </Text>
                  </View>
                  <View style={styles.accountProjectionRow}>
                    <Text style={styles.accountProjectionLabel}>Quedará en</Text>
                    <Text style={styles.accountProjectionStrong}>
                      {formatCurrency(projectedAccountBalance, selectedAccount.currencyCode)}
                    </Text>
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}
      </>

      {/* Description */}
      <View>
        <Text style={styles.label}>Descripción (opcional)</Text>
        <TextField fieldId="description"
          style={styles.textInput}
          value={description}
          onChangeText={setDescription}
          placeholder="Ej. Cuota enero, transferencia bancaria..."
          placeholderTextColor={COLORS.storm}
          returnKeyType="next"
        />
      </View>

      {/* Notes */}
      <View>
        <Text style={styles.label}>Notas (opcional)</Text>
        <TextField fieldId="notes"
          style={styles.textInput}
          value={notes}
          onChangeText={setNotes}
          placeholder="Referencia, número de operación..."
          placeholderTextColor={COLORS.storm}
          returnKeyType="done"
        />
      </View>

      <View style={styles.attachmentSection}>
        {isEditMode && editEventAttachmentsLoading ? (
          <Text style={styles.attachmentSyncNote}>Cargando comprobantes...</Text>
        ) : null}
        {!isEditMode ? (
          <Text style={styles.attachmentSyncNote}>
            {createMovement
              ? `Se guardan con el ${paymentWord.toLowerCase()}, y con el ${actsAsCollector ? "ingreso" : "gasto"} si lo ${actsAsCollector ? "sumas a" : "restas de"} la cuenta.`
              : `Se guardan con el ${paymentWord.toLowerCase()}.`}
          </Text>
        ) : null}
        {isEditMode && editEvent?.movementId ? (
          <Text style={styles.attachmentSyncNote}>
            Los cambios en comprobantes se reflejaran tambien en el movimiento vinculado.
          </Text>
        ) : null}
        <AttachmentPicker
          entityType="obligation-event"
          entityId={isEditMode ? editEvent?.id : null}
          attachments={attachments}
          onChange={setAttachments}
          isHydratingExisting={isEditMode && editEventAttachmentsLoading}
          onRetryExisting={editEventAttachmentsError ? () => { void reloadEventAttachments(); } : undefined}
        />
      </View>

      {/* Edit mode: show how pending will change */}
      {isEditMode && editEvent && obligation ? (
        <EditPaymentImpact
          currentPending={obligation.pendingAmount}
          oldAmount={editEvent.amount}
          newAmount={(parseFormAmountInput(amount) ?? Number.NaN) || 0}
          currency={obligation.currencyCode}
        />
      ) : null}




    </BottomSheet>
  </>
    </FormFeedbackProvider>
  );
}

const styles = StyleSheet.create({
  field: { gap: SPACING.sm },
  sectionLabel: {
    fontFamily: FONT_FAMILY.bodySemibold,
    fontSize: FONT_SIZE.xs,
    color: COLORS.storm,
    textTransform: "uppercase",
    letterSpacing: 0.8,
  },
  group: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: SURFACE.cardBorder,
    backgroundColor: SURFACE.card,
    overflow: "hidden",
  },
  contextCard: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: SURFACE.cardBorder,
    backgroundColor: SURFACE.card,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    gap: SPACING.xs,
  },
  contextRow: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: SPACING.md,
  },
  contextLabel: { fontFamily: FONT_FAMILY.body, fontSize: FONT_SIZE.sm, color: COLORS.storm },
  contextHint: {
    fontFamily: FONT_FAMILY.body,
    fontSize: FONT_SIZE.xs,
    lineHeight: 18,
    color: COLORS.storm,
    marginTop: 2,
  },
  contextValue: { fontFamily: FONT_FAMILY.heading, fontSize: FONT_SIZE.md, color: COLORS.ink },
  label: {
    fontSize: FONT_SIZE.xs,
    fontFamily: FONT_FAMILY.bodySemibold,
    color: COLORS.storm,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginBottom: SPACING.xs,
  },
  textInput: {
    backgroundColor: SURFACE.card,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: SURFACE.cardBorder,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    fontSize: FONT_SIZE.md,
    color: COLORS.ink,
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: SURFACE.card,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    borderWidth: 1,
    borderColor: SURFACE.cardBorder,
  },
  switchInfo: { flex: 1, gap: 2, marginRight: SPACING.md },
  switchLabel: { fontSize: FONT_SIZE.sm, fontFamily: FONT_FAMILY.bodyMedium, color: COLORS.ink },
  switchDesc: { fontSize: FONT_SIZE.xs, color: COLORS.storm },
  pillWrap: { borderRadius: RADIUS.md },
  pillWrapError: {
    borderWidth: 1,
    borderColor: COLORS.danger,
    padding: SPACING.xs,
  },
  pill: {
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.xs + 2,
    borderRadius: RADIUS.full,
    backgroundColor: SURFACE.card,
    borderWidth: 1,
    borderColor: SURFACE.cardBorder,
  },
  fieldError: {
    fontSize: FONT_SIZE.xs,
    color: COLORS.danger,
    marginTop: 4,
  },
  accountProjectionCard: {
    marginTop: SPACING.sm,
    backgroundColor: SURFACE.card,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: SURFACE.cardBorder,
    padding: SPACING.md,
    gap: SPACING.sm,
  },
  accountProjectionTitle: {
    color: COLORS.ink,
    fontSize: FONT_SIZE.sm,
    fontFamily: FONT_FAMILY.bodySemibold,
  },
  accountProjectionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: SPACING.sm,
  },
  accountProjectionLabel: {
    color: COLORS.storm,
    fontSize: FONT_SIZE.xs,
    fontFamily: FONT_FAMILY.bodyMedium,
  },
  accountProjectionValue: {
    color: COLORS.ink,
    fontSize: FONT_SIZE.sm,
    fontFamily: FONT_FAMILY.bodySemibold,
  },
  accountProjectionStrong: {
    color: COLORS.ink,
    fontSize: FONT_SIZE.md,
    fontFamily: FONT_FAMILY.heading,
  },
  accountProjectionPositive: {
    color: COLORS.income,
  },
  accountProjectionNegative: {
    color: COLORS.danger,
  },
  submitBtn: { marginTop: SPACING.sm },
  attachmentSection: {
    gap: SPACING.sm,
  },
  attachmentSyncNote: {
    fontSize: FONT_SIZE.xs,
    color: COLORS.storm,
    fontFamily: FONT_FAMILY.body,
    lineHeight: 18,
  },
  submitErrorBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: SPACING.sm,
    padding: SPACING.md,
    borderRadius: RADIUS.lg,
    backgroundColor: COLORS.danger + "18",
    borderWidth: 1,
    borderColor: COLORS.danger + "44",
  },
  submitErrorText: {
    flex: 1,
    fontFamily: FONT_FAMILY.bodyMedium,
    fontSize: FONT_SIZE.sm,
    color: COLORS.danger,
    lineHeight: 20,
  },
});

// ─── Edit impact preview ──────────────────────────────────────────────────────

function EditPaymentImpact({
  currentPending,
  oldAmount,
  newAmount,
  currency,
}: {
  currentPending: number;
  oldAmount: number;
  newAmount: number;
  currency: string;
}) {
  // current pending already has oldAmount subtracted; to project: add it back, subtract newAmount
  const projected = Math.max(0, currentPending + oldAmount - newAmount);
  const diff = projected - currentPending;
  const fmt = (n: number) =>
    `${currency} ${n.toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const diffColor = diff > 0 ? COLORS.danger : diff < 0 ? COLORS.income : COLORS.storm;


  return (
    <View style={epStyles.container}>
      <View style={epStyles.header}>
        <Info size={13} color={COLORS.storm} strokeWidth={2} />
        <Text style={epStyles.headerText}>Impacto en obligación</Text>
      </View>
      <View style={epStyles.row}>
        <View style={epStyles.col}>
          <Text style={epStyles.colLabel}>Pendiente actual</Text>
          <Text style={epStyles.colValue}>{fmt(currentPending)}</Text>
        </View>
        <ArrowRight size={14} color={COLORS.storm} />
        <View style={epStyles.col}>
          <Text style={epStyles.colLabel}>Quedará en</Text>
          <Text style={[epStyles.colValue, { color: diffColor }]}>{fmt(projected)}</Text>
        </View>
      </View>
    </View>
  );
}

const epStyles = StyleSheet.create({
  container: {
    backgroundColor: SURFACE.card,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: SURFACE.cardBorder,
    padding: SPACING.md,
    gap: SPACING.sm,
  },
  header: { flexDirection: "row", alignItems: "center", gap: SPACING.xs },
  headerText: { fontSize: FONT_SIZE.xs, color: COLORS.storm, fontFamily: FONT_FAMILY.bodyMedium, textTransform: "uppercase", letterSpacing: 0.4 },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: SPACING.sm },
  col: { flex: 1, gap: 2, alignItems: "center" },
  colLabel: { fontSize: FONT_SIZE.xs, color: COLORS.storm },
  colValue: { fontSize: FONT_SIZE.md, fontFamily: FONT_FAMILY.heading, color: COLORS.ink },
});
