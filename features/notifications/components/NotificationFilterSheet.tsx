import { StyleSheet, Text, View } from "react-native";
import { ChoiceRow } from "@jorgeguerrero26/darkcompany-ui-native/controls/ChoiceRow";

import { BottomSheet } from "../../../components/ui/BottomSheet";
import { COLORS, FONT_FAMILY, FONT_SIZE, SPACING } from "../../../constants/theme";
import {
  NOTIFICATION_FILTERS,
  NOTIFICATION_KIND_GROUPS,
  type NotificationFilter,
  type NotificationKindGroup,
} from "../lib/notificationSections";

type Props = {
  visible: boolean;
  onClose: () => void;
  priority: NotificationFilter;
  onPriorityChange: (value: NotificationFilter) => void;
  kind: NotificationKindGroup;
  onKindChange: (value: NotificationKindGroup) => void;
  unreadOnly: boolean;
  onUnreadOnlyChange: (value: boolean) => void;
};

export function NotificationFilterSheet({
  visible, onClose, priority, onPriorityChange, kind, onKindChange, unreadOnly, onUnreadOnlyChange,
}: Props) {
  return (
    <BottomSheet visible={visible} onClose={onClose} title="Filtrar notificaciones" snapHeight={0.75}>
      <View style={styles.content}>
        <Text style={styles.heading}>Estado</Text>
        <ChoiceRow variant="divided" label="Todas" selected={!unreadOnly} onPress={() => onUnreadOnlyChange(false)} />
        <ChoiceRow variant="divided" label="Solo sin leer" selected={unreadOnly} onPress={() => onUnreadOnlyChange(true)} />

        <Text style={styles.heading}>Prioridad</Text>
        {NOTIFICATION_FILTERS.map((option) => (
          <ChoiceRow variant="divided" key={option.value} label={option.label} selected={priority === option.value}
            onPress={() => onPriorityChange(option.value)} />
        ))}

        <Text style={styles.heading}>Tipo</Text>
        {NOTIFICATION_KIND_GROUPS.map((option) => (
          <ChoiceRow variant="divided" key={option.value} label={option.label} selected={kind === option.value}
            onPress={() => onKindChange(option.value)} />
        ))}
      </View>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: SPACING.xl, paddingBottom: SPACING.xxl },
  heading: {
    marginTop: SPACING.lg,
    marginBottom: SPACING.xs,
    fontFamily: FONT_FAMILY.bodyMedium,
    fontSize: FONT_SIZE.xs,
    color: COLORS.storm,
    textTransform: "uppercase",
  },
});
