import type { ReactNode } from "react";
import { Text } from "react-native";
import { loadObligationInvite, ObligationInvitePreviewError } from "../../../services/obligation-invites";
import { ObligationInviteFlow } from "../ObligationInviteFlow";

const { act, create } = require("react-test-renderer");
const mockGoBack = jest.fn();

jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("expo-router", () => ({ useRouter: () => ({}) }));
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
jest.mock("../../../hooks/useOriginBackNavigation", () => ({ useOriginBackNavigation: () => ({ handleBack: mockGoBack }) }));
jest.mock("../../../lib/auth-context", () => ({ useAuth: () => ({ session: null, isLoading: true }) }));
jest.mock("../../../lib/obligation-invite-local-notif", () => ({}));
jest.mock("../../../lib/pending-obligation-invite", () => ({}));
jest.mock("../../../hooks/useToast", () => ({ useToast: () => ({}) }));
jest.mock("../../layout/ScreenHeader", () => ({ ScreenHeader: () => null }));
jest.mock("../../ui/Card", () => ({ Card: ({ children }: { children: ReactNode }) => <>{children}</> }));
jest.mock("../../ui/AmountDisplay", () => ({ formatCurrency: (amount: number) => String(amount) }));
jest.mock("../../../services/obligation-invites", () => ({
  ...jest.requireActual("../../../services/obligation-invites"),
  loadObligationInvite: jest.fn(),
}));
jest.mock("../../../lib/supabase", () => ({}));
jest.mock("../../../services/queries/workspace-data", () => ({}));

it("permite recargar la invitación en la misma pantalla tras un error de conexión", async () => {
  jest.mocked(loadObligationInvite)
    .mockRejectedValueOnce(new ObligationInvitePreviewError("Revisa tu conexión", true))
    .mockResolvedValueOnce({
      title: "Préstamo de prueba",
      direction: "receivable",
      counterparty: "Contacto",
      currencyCode: "PEN",
      principalAmount: 100,
      pendingAmount: 100,
      status: "pending",
    });
  let tree: ReturnType<typeof create>;
  await act(async () => { tree = create(<ObligationInviteFlow token="invite-token" />); });

  const renderedText = () => tree.root.findAllByType(Text).map((node: { props: { children: unknown } }) => node.props.children);
  expect(renderedText()).toContain("Revisa tu conexión");
  const retry = tree!.root.findAllByProps({ label: "Reintentar" })[0];
  await act(async () => { retry.props.onPress(); });

  expect(renderedText()).toContain("Préstamo de prueba");
  expect(mockGoBack).not.toHaveBeenCalled();
  expect(loadObligationInvite).toHaveBeenCalledTimes(2);
  act(() => tree.unmount());
});
