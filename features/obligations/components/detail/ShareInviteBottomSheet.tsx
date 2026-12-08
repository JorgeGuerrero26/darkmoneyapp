import { Text, View, type StyleProp, type ViewStyle, type TextStyle } from "react-native";

import { BottomSheet } from "../../../../components/ui/BottomSheet";
import { FormFeedbackProvider, FormSubmitBar } from "../../../../components/ui/FormFeedback";
import { Input } from "../../../../components/ui/Input";
import { obligationInviteEmailField } from "../../../../lib/obligation-share";

export type ShareInviteBottomSheetStyles = {
  shareSheet: StyleProp<ViewStyle>;
  shareSheetSub: StyleProp<TextStyle>;
};

type Props = {
  styles: ShareInviteBottomSheetStyles;
  visible: boolean;
  shareEmail: string;
  isSubmitting: boolean;
  onChangeEmail: (value: string) => void;
  onSubmit: () => Promise<void>;
  onClose: () => void;
};

export function ShareInviteBottomSheet({
  styles,
  visible,
  shareEmail,
  isSubmitting,
  onChangeEmail,
  onSubmit,
  onClose,
}: Props) {
  return (
    <FormFeedbackProvider
      visible={visible}
      busy={isSubmitting}
      fields={{ shareEmail: obligationInviteEmailField(shareEmail) }}
      onSubmit={onSubmit}
    >
      <BottomSheet
        visible={visible}
        onClose={onClose}
        title="Compartir obligación"
        footer={
          <FormSubmitBar
            label="Enviar invitación"
            failureTitle="No se pudo enviar la invitación"
            onSubmit={onSubmit}
            loading={isSubmitting}
          />
        }
      >
        <View style={styles.shareSheet}>
          <Text style={styles.shareSheetSub}>
            La otra parte podrá ver el estado y registrar pagos
          </Text>
          <Input
            fieldId="shareEmail"
            label="Correo del destinatario"
            value={shareEmail}
            onChangeText={onChangeEmail}
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="correo@ejemplo.com"
          />
        </View>
      </BottomSheet>
    </FormFeedbackProvider>
  );
}
