import { isDashboardDataUnavailable, retryDashboardData } from "../dashboardDataAvailability";

const WS = [{ id: 1 }];

describe("isDashboardDataUnavailable", () => {
  it("con todo cargado, el dashboard puede afirmar lo que muestra", () => {
    expect(isDashboardDataUnavailable({
      knownWorkspaces: WS,
      activeWorkspaceId: 1,
      hasSnapshot: true,
    })).toBe(false);
  });

  /**
   * El caso que se rompió: la válvula de 15 s soltó la UI con `user-workspaces` en pending, el
   * store seguía en su `[]` inicial, y el dashboard mostró S/ 0.00 + "aún no hay cuentas
   * activas" a un usuario con 10 cuentas y 730 movimientos.
   */
  it("no afirma nada si todavía no sabe si el usuario tiene workspaces", () => {
    expect(isDashboardDataUnavailable({
      knownWorkspaces: undefined,
      activeWorkspaceId: null,
      hasSnapshot: false,
    })).toBe(true);
  });

  it("no afirma nada si hay workspaces pero ninguno resolvió como activo", () => {
    expect(isDashboardDataUnavailable({
      knownWorkspaces: WS,
      activeWorkspaceId: null,
      hasSnapshot: false,
    })).toBe(true);
  });

  it("no afirma nada si hay workspace activo pero falta el snapshot", () => {
    expect(isDashboardDataUnavailable({
      knownWorkspaces: WS,
      activeWorkspaceId: 1,
      hasSnapshot: false,
    })).toBe(true);
  });

  /**
   * La contraparte imprescindible: un usuario nuevo SÍ debe ver el estado vacío. Si este caso
   * devolviera true, se le mostraría "no pudimos cargar" para siempre y no podría empezar.
   */
  it("un usuario confirmado sin workspaces sí ve el estado vacío", () => {
    expect(isDashboardDataUnavailable({
      knownWorkspaces: [],
      activeWorkspaceId: null,
      hasSnapshot: false,
    })).toBe(false);
  });
});

describe("retryDashboardData", () => {
  function recovery(knownWorkspaces: typeof WS | undefined, activeWorkspaceId: number | null, hasSnapshot = false) {
    return {
      knownWorkspaces,
      activeWorkspaceId,
      hasSnapshot,
      refetchWorkspaces: jest.fn().mockResolvedValue(undefined),
      refetchSnapshot: jest.fn().mockResolvedValue(undefined),
    };
  }

  it("vuelve a cargar los espacios antes de poder consultar el resumen", async () => {
    const input = recovery(undefined, null);
    await retryDashboardData(input);
    expect(input.refetchWorkspaces).toHaveBeenCalledTimes(1);
    expect(input.refetchSnapshot).not.toHaveBeenCalled();
  });

  it("reintenta solo el resumen cuando el espacio activo ya se conoce", async () => {
    const input = recovery(WS, 1);
    await retryDashboardData(input);
    expect(input.refetchSnapshot).toHaveBeenCalledTimes(1);
    expect(input.refetchWorkspaces).not.toHaveBeenCalled();
  });

  it("recupera ambas consultas cuando se conserva el espacio activo pero faltan datos", async () => {
    const input = recovery(undefined, 1);
    await retryDashboardData(input);
    expect(input.refetchWorkspaces).toHaveBeenCalledTimes(1);
    expect(input.refetchSnapshot).toHaveBeenCalledTimes(1);
  });
});
