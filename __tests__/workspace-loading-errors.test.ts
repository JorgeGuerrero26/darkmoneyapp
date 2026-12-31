import type { QueryClient } from "@tanstack/react-query";
import { offlineRuntime } from "../lib/offline/instance";

const mockFrom = jest.fn();
const mockUseQuery = jest.fn();

jest.mock("@tanstack/react-query", () => ({
  useMutation: jest.fn(),
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useQueryClient: jest.fn(),
}));

// El hook se invoca como función suelta (sin render), así que useMemo/useCallback
// no pueden pasar por el dispatcher real de React.
jest.mock("react", () => ({
  ...jest.requireActual("react"),
  useMemo: (factory: () => unknown) => factory(),
  useCallback: (fn: unknown) => fn,
}));

jest.mock("../lib/supabase", () => ({
  supabase: { from: (...args: unknown[]) => mockFrom(...args) },
  supabaseAnonKey: "test-anon-key",
  supabaseUrl: "https://example.test",
}));

jest.mock("../lib/query-client", () => ({
  STALE: { realtime: 0, short: 30_000, medium: 300_000, long: 1_800_000, session: Infinity },
  queryClient: {
    getQueryData: jest.fn(),
    invalidateQueries: jest.fn(),
    setQueriesData: jest.fn(),
  },
}));

jest.mock("../store/ui-store", () => ({
  useUiStore: Object.assign(jest.fn(), { getState: jest.fn(() => ({})) }),
}));

import {
  fetchUserWorkspaces,
  fetchWorkspaceDeferred,
  fetchWorkspaceSnapshot,
  refreshSnapshotDomains,
  useWorkspaceSnapshotQuery,
} from "../services/queries/workspace-data";

type QueryError = {
  message: string;
  code?: string;
  details?: string;
  hint?: string;
};

type QueryResult = { data: unknown[] | null; error: QueryError | null };

function arrangeWorkspaceQueries(memberships: QueryResult, workspaces: QueryResult) {
  mockFrom.mockImplementation((table: string) => ({
    select: jest.fn(() => {
      if (table === "workspace_members") {
        return { eq: jest.fn().mockResolvedValue(memberships) };
      }
      if (table === "workspaces") return Promise.resolve(workspaces);
      throw new Error(`Tabla inesperada: ${table}`);
    }),
  }));
}

function createQueryChain(result: QueryResult) {
  const query: Record<string, unknown> = {};
  for (const method of ["select", "eq", "order", "not", "or", "gte", "limit", "in", "range"]) {
    query[method] = jest.fn(() => query);
  }
  query.then = (
    resolve: (value: QueryResult) => unknown,
    reject: (reason: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject);
  return query;
}

function arrangeSnapshotQueries(results: Partial<Record<string, QueryResult>> = {}) {
  const success: QueryResult = { data: [], error: null };
  mockFrom.mockImplementation((table: string) =>
    createQueryChain(results[table] ?? success),
  );
}

describe("fetchUserWorkspaces", () => {
  beforeEach(() => {
    mockFrom.mockReset();
  });

  it("con respuestas válidas conserva el resultado vacío real", async () => {
    arrangeWorkspaceQueries(
      { data: [], error: null },
      { data: [], error: null },
    );

    await expect(fetchUserWorkspaces("user-1")).resolves.toEqual([]);
  });

  it("propaga un error al consultar memberships en vez de devolver []", async () => {
    const error = { code: "42501", message: "permission denied" };
    arrangeWorkspaceQueries(
      { data: null, error },
      { data: [], error: null },
    );

    await expect(fetchUserWorkspaces("user-1")).rejects.toThrow("42501 | permission denied");
  });

  it("propaga un error al consultar workspaces en vez de devolver []", async () => {
    const error = new Error("Request aborted");
    arrangeWorkspaceQueries(
      { data: [], error: null },
      { data: null, error },
    );

    await expect(fetchUserWorkspaces("user-1")).rejects.toThrow("Request aborted");
  });
});

describe("fetchWorkspaceSnapshot", () => {
  beforeEach(() => {
    mockFrom.mockReset();
  });

  it.each([
    "workspace_members",
    "workspaces",
    "accounts",
    "v_account_balances",
    "categories",
    "counterparties",
    "subscriptions",
    "recurring_income",
    "v_latest_exchange_rates",
  ])("rechaza el snapshot cuando falla el dominio core %s", async (table) => {
    arrangeSnapshotQueries({
      [table]: {
        data: null,
        error: { code: "57000", message: `${table} unavailable` },
      },
    });

    await expect(fetchWorkspaceSnapshot("user-1", 7)).rejects.toThrow(
      `57000 | ${table} unavailable`,
    );
  });

  it("mantiene best-effort solo para los historiales analíticos de movimientos", async () => {
    arrangeSnapshotQueries({
      movements: {
        data: null,
        error: { code: "57000", message: "movement history unavailable" },
      },
    });

    await expect(fetchWorkspaceSnapshot("user-1", 7)).resolves.toEqual(
      expect.objectContaining({
        subscriptionPostedMovements: [],
        categoryPostedMovements: [],
        counterpartyPostedMovements: undefined,
        catalogHistoryErrors: expect.objectContaining({
          categories: expect.any(String), contacts: expect.any(String),
        }),
      }),
    );
  });

  const head = {
    id: 10, workspace_id: 7, created_by_user_id: "user-1", status: "posted",
    movement_type: "expense", occurred_at: "2026-12-01T12:00:00Z",
    source_account_id: 3, source_amount: 20, destination_account_id: null, destination_amount: null,
    category_id: 2, subscription_id: 5, counterparty_id: null,
    metadata: { split_group: "g", split_index: 1, split_total: 2 },
  };
  const part = {
    ...head, id: 11, source_amount: 15, subscription_id: null, category_id: null,
    counterparty_id: 9, metadata: { ...head.metadata, split_index: 2 },
  };

  it("comparte las filas y reúne los pagos divididos solo para suscripciones", async () => {
    arrangeSnapshotQueries({ movements: { data: [head, part], error: null } });
    const snapshot = await fetchWorkspaceSnapshot("user-1", 7);
    expect(snapshot.categoryPostedMovements).toMatchObject([{ id: 10, amount: 20, categoryId: 2 }]);
    expect(snapshot.counterpartyPostedMovements).toMatchObject([{ id: 11, amount: 15, counterpartyId: 9 }]);
    expect(snapshot.subscriptionPostedMovements).toMatchObject([
      { id: 10, amount: 35, subscriptionId: 5, receiptPartIds: [10, 11] },
    ]);
    expect(mockFrom.mock.calls.filter(([table]) => table === "movements")).toHaveLength(2);
  });

  it("una división incompleta solo afecta al historial de suscripciones", async () => {
    arrangeSnapshotQueries({ movements: { data: [head], error: null } });
    const snapshot = await fetchWorkspaceSnapshot("user-1", 7);
    expect(snapshot.catalogHistoryErrors).toEqual({ subscriptions: expect.any(String) });
    expect(snapshot.categoryPostedMovements).toMatchObject([{ id: 10, amount: 20 }]);
    expect(snapshot.subscriptionPostedMovements).toEqual([]);
  });

  it("descarta una página que contiene movimientos de otro espacio", async () => {
    arrangeSnapshotQueries({ movements: { data: [{ ...part, workspace_id: 8 }], error: null } });
    const snapshot = await fetchWorkspaceSnapshot("user-1", 7);
    expect(snapshot.counterpartyPostedMovements).toBeUndefined();
    expect(snapshot.catalogHistoryErrors?.contacts).toEqual(expect.any(String));
  });

  describe("catálogos de la copia local", () => {
    const access = {
      workspace_members: { data:[{ workspace_id:7,role:"owner" }],error:null },
      workspaces: { data:[{ id:7, name:"Prueba", base_currency_code:"PEN" }],error:null },
    };
    const categories = [
      { id:2, name:"B", workspace_id:7, sort_order:2, updated_at:"2026-12-01" },
      { id:1, name:"A", workspace_id:7, sort_order:1, updated_at:"2026-12-01" },
    ];
    const catalogs = ["accounts","categories","counterparties","subscriptions","recurring_income"];
    beforeEach(() => {
      arrangeSnapshotQueries(access);
      jest.spyOn(offlineRuntime,"canReadLocal").mockReturnValue(true);
      jest.spyOn(offlineRuntime,"ownsLocalMirror").mockImplementation((uid,ws) => uid === "user-1" && ws === 7);
      jest.spyOn(offlineRuntime,"listRows").mockImplementation(async (_ws,table) =>
        table === "categories" ? categories : []);
    });
    afterEach(() => jest.restoreAllMocks());

    it("omite los cinco catálogos hidratados, conserva saldos, membresías y orden local", async () => {
      const snapshot = await fetchWorkspaceSnapshot("user-1",7);
      const tables = mockFrom.mock.calls.map(([table]) => table);
      expect(tables.filter(table => catalogs.includes(table))).toEqual([]);
      expect(tables).toEqual(expect.arrayContaining([
        "workspace_members","workspaces","v_account_balances","v_counterparty_summary","v_latest_exchange_rates",
      ]));
      expect(tables).toHaveLength(5);
      expect(snapshot.categories.map(c => c.id)).toEqual([1,2]);
    });

    it("consulta únicamente las tablas sin hidratar o ilegibles y acepta una tabla local vacía", async () => {
      jest.mocked(offlineRuntime.listRows).mockImplementation(async (_ws,table) => {
        if (table === "categories") throw Error("SQLite unavailable");
        return table === "accounts" ? null : [];
      });
      arrangeSnapshotQueries({ ...access, categories:{ data:categories,error:null } });
      const snapshot = await fetchWorkspaceSnapshot("user-1",7);
      const tables = mockFrom.mock.calls.map(([table]) => table);
      expect(tables.filter(table => catalogs.includes(table)).sort()).toEqual(["accounts","categories"]);
      expect(snapshot.categories).toHaveLength(2);
    });

    it("bloquea el cambio de identidad, la revocación y las filas ajenas", async () => {
      await expect(fetchWorkspaceSnapshot("user-2",7)).rejects.toThrow("sesión");
      arrangeSnapshotQueries();
      await expect(fetchWorkspaceSnapshot("user-1",7)).rejects.toThrow("acceso");
      arrangeSnapshotQueries(access);
      jest.mocked(offlineRuntime.listRows).mockResolvedValue([{ id:5,workspace_id:9,updated_at:"2026-12-01" }]);
      await expect(fetchWorkspaceSnapshot("user-1",7)).rejects.toThrow("otro espacio");
      jest.mocked(offlineRuntime.ownsLocalMirror).mockReturnValueOnce(true).mockReturnValue(false);
      await expect(fetchWorkspaceSnapshot("user-1",7)).rejects.toThrow("sesión");
    });
  });

  it("ya no pide obligaciones ni presupuestos: eso vive en la query diferida", async () => {
    arrangeSnapshotQueries();

    await fetchWorkspaceSnapshot("user-1", 7);

    const consultadas = mockFrom.mock.calls.map(([table]) => table);
    expect(consultadas.filter((table) => table === "movements")).toHaveLength(1);
    expect(consultadas).not.toContain("v_budget_progress");
    expect(consultadas).not.toContain("v_obligation_summary");
    expect(consultadas).not.toContain("obligation_events");
  });
});

describe("fetchWorkspaceDeferred", () => {
  beforeEach(() => {
    mockFrom.mockReset();
  });

  it.each([
    "v_budget_progress",
    "v_obligation_summary",
    "obligations",
  ])("rechaza la parte diferida cuando falla %s", async (table) => {
    arrangeSnapshotQueries({
      [table]: {
        data: null,
        error: { code: "57000", message: `${table} unavailable` },
      },
    });

    await expect(fetchWorkspaceDeferred(7, new Map())).rejects.toThrow(
      `57000 | ${table} unavailable`,
    );
  });

  it("resuelve obligaciones y presupuestos vacíos sin tocar obligation_events", async () => {
    arrangeSnapshotQueries();

    await expect(fetchWorkspaceDeferred(7, new Map())).resolves.toEqual({
      budgets: [],
      obligations: [],
    });
    // Sin obligaciones no hay IDs que consultar: la 4ª consulta se salta.
    expect(mockFrom.mock.calls.map(([table]) => table)).not.toContain("obligation_events");
  });
});

describe("useWorkspaceSnapshotQuery", () => {
  beforeEach(() => {
    mockUseQuery.mockClear();
    mockUseQuery.mockReturnValue({ data: undefined });
  });

  const perfil = {
    id: "user-1",
    email: "user@example.test",
    fullName: "Test User",
    initials: "TU",
    baseCurrencyCode: "PEN",
    timezone: "America/Lima",
    avatarUrl: null,
  };

  it("no habilita la query diferida hasta que el núcleo tiene datos", () => {
    useWorkspaceSnapshotQuery(perfil, 7);

    const [coreOptions, deferredOptions] = mockUseQuery.mock.calls.map(([opts]) => opts as any);
    expect(coreOptions.enabled).toBe(true);
    // Sin snapshot núcleo en cache no hay mapa de contrapartes que pasarle.
    expect(deferredOptions.enabled).toBe(false);
    expect(deferredOptions.queryKey).toEqual(["workspace-snapshot", 7, "user-1", "deferred"]);
  });

  it("con deferred: false nunca habilita la parte diferida", () => {
    mockUseQuery.mockReturnValue({ data: { accounts: [] } });

    useWorkspaceSnapshotQuery(perfil, 7, { deferred: false });

    const [, deferredOptions] = mockUseQuery.mock.calls.map(([opts]) => opts as any);
    expect(deferredOptions.enabled).toBe(false);
  });

  /**
   * `deferredLoading` decía "cargando" mientras no hubiera datos, sin mirar por qué. Con
   * `retry: 1`, dos intentos fallidos dejaban la consulta en error y quieta, y la pantalla de
   * créditos y deudas pintaba el skeleton para siempre: solo se salía yendo a otra pantalla y
   * volviendo. En app_error_logs esa consulta falla 1-2 veces por día, todos los días.
   */
  it("si la diferida se rindió, deja de decir que carga y avisa del fallo", () => {
    mockUseQuery
      .mockReturnValueOnce({ data: { accounts: [] } })
      .mockReturnValueOnce({ data: undefined, isError: true });

    const result = useWorkspaceSnapshotQuery(perfil, 7);

    expect(result.deferredLoading).toBe(false);
    expect(result.deferredFailed).toBe(true);
  });

  it("mientras la diferida sigue viva, carga y NO se marca como fallo", () => {
    mockUseQuery
      .mockReturnValueOnce({ data: { accounts: [] } })
      .mockReturnValueOnce({ data: undefined, isError: false });

    const result = useWorkspaceSnapshotQuery(perfil, 7);

    expect(result.deferredLoading).toBe(true);
    expect(result.deferredFailed).toBe(false);
  });

  it("con datos diferidos no hay ni carga ni fallo", () => {
    mockUseQuery
      .mockReturnValueOnce({ data: { accounts: [] } })
      .mockReturnValueOnce({ data: { budgets: [], obligations: [] }, isError: false });

    const result = useWorkspaceSnapshotQuery(perfil, 7);

    expect(result.deferredLoading).toBe(false);
    expect(result.deferredFailed).toBe(false);
  });

  /** El botón "Reintentar" del estado de error solo debe repetir la diferida, no el núcleo. */
  it("retryDeferred refetchea solo la parte diferida", () => {
    const coreRefetch = jest.fn();
    const deferredRefetch = jest.fn();
    mockUseQuery
      .mockReturnValueOnce({ data: { accounts: [] }, refetch: coreRefetch })
      .mockReturnValueOnce({ data: undefined, isError: true, refetch: deferredRefetch });

    useWorkspaceSnapshotQuery(perfil, 7).retryDeferred();

    expect(deferredRefetch).toHaveBeenCalledTimes(1);
    expect(coreRefetch).not.toHaveBeenCalled();
  });

  it("hace como máximo dos intentos totales", () => {
    useWorkspaceSnapshotQuery(
      {
        id: "user-1",
        email: "user@example.test",
        fullName: "Test User",
        initials: "TU",
        baseCurrencyCode: "PEN",
        timezone: "America/Lima",
        avatarUrl: null,
      },
      7,
    );

    expect(mockUseQuery).toHaveBeenCalledWith(
      expect.objectContaining({ placeholderData: undefined, retry: 1 }),
    );
  });
});

describe("refreshSnapshotDomains", () => {
  beforeEach(() => {
    mockFrom.mockReset();
  });

  it("refresca los historiales de categorías, suscripciones y contactos", async () => {
    arrangeSnapshotQueries({
      movements: {
        data: [
          {
            id: 99,
            workspace_id: 7,
            category_id: 4,
            subscription_id: 8,
            counterparty_id: 5,
            movement_type: "expense",
            status: "posted",
            occurred_at: "2026-07-29T12:00:00.000Z",
            source_amount: 25,
            destination_amount: null,
            source_account_id: 3,
            destination_account_id: null,
          },
        ],
        error: null,
      },
    });

    const current = {
      workspaces: [{ id: 7, baseCurrencyCode: "PEN" }],
      accounts: [{ id: 3, currencyCode: "PEN" }],
      exchangeRates: [],
    };
    const setQueriesData = jest.fn();
    const queryClient = {
      getQueriesData: jest.fn(() => [["workspace-snapshot", current]]),
      setQueriesData,
      invalidateQueries: jest.fn(),
    };

    await refreshSnapshotDomains(
      queryClient as unknown as QueryClient,
      7,
      ["categoryMovements", "subscriptionMovements", "counterpartyMovements"],
    );

    expect(mockFrom.mock.calls.filter(([table]) => table === "movements")).toHaveLength(1);
    expect(setQueriesData).toHaveBeenCalledTimes(1);
    const updater = setQueriesData.mock.calls[0][1] as (value: typeof current) => Record<string, unknown>;
    const updated = updater(current);
    expect(updated.categoryPostedMovements).toHaveLength(1);
    expect(updated.subscriptionPostedMovements).toHaveLength(1);
    expect(updated.counterpartyPostedMovements).toHaveLength(1);
  });
});
