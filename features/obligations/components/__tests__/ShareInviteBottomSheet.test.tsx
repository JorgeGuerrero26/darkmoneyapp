import type { ReactNode } from "react";
import { Text } from "react-native";
import { obligationInviteEmailField } from "../../../../lib/obligation-share";
import { ShareInviteBottomSheet } from "../detail/ShareInviteBottomSheet";

const { act, create } = require("react-test-renderer");

jest.mock("../../../../components/ui/BottomSheet", () => ({
  BottomSheet: ({ children, footer }: { children: ReactNode; footer: ReactNode }) => (
    <>{children}{footer}</>
  ),
}));

it("marca el dominio escrito por error y permite enviar al corregirlo", async () => {
  const onSubmit = jest.fn().mockResolvedValue(undefined);
  const props = {
    styles: { shareSheet: undefined, shareSheetSub: undefined },
    visible: true,
    isSubmitting: false,
    onChangeEmail: jest.fn(),
    onSubmit,
    onClose: jest.fn(),
  };
  let tree: ReturnType<typeof create>;

  act(() => { tree = create(<ShareInviteBottomSheet {...props} shareEmail="Persona@GMAIL.COMJ " />); });

  const pressSend = () => tree.root.findAllByProps({ accessibilityLabel: "Enviar invitación" })[0].props.onPress();
  act(pressSend);

  expect(onSubmit).not.toHaveBeenCalled();
  expect(tree!.root.findAllByType(Text).map((node: { props: { children: unknown } }) => node.props.children))
    .toContain("Revisa el dominio. ¿Quisiste escribir gmail.com?");

  await act(async () => {
    tree.update(<ShareInviteBottomSheet {...props} shareEmail="persona@gmail.com" />);
  });
  await act(async () => { pressSend(); });

  expect(onSubmit).toHaveBeenCalledTimes(1);
  act(() => tree.unmount());
});

it("conserva otros dominios válidos y permite omitir el correo al guardar la obligación", () => {
  expect(obligationInviteEmailField("persona@ejemplo.com.pe").invalid).toBeNull();
  expect(obligationInviteEmailField("persona@ejemplo").invalid).toBe("Escribe un correo válido");
  expect(obligationInviteEmailField(" ", true).missing).toBeNull();
  expect(obligationInviteEmailField(" ").missing).toBe("Escribe el correo del destinatario");
});
