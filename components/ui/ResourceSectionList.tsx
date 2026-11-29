import { ResourceSectionList as FamilyResourceSectionList, type ResourceSection, type ResourceSectionListProps } from "@jorgeguerrero26/darkcompany-ui-native/controls/ResourceSectionList";
import { IOS_FLOATING_TAB_BAR_SPACE } from "../../constants/floating-tab-bar";
export type { ResourceSection };
export function ResourceSectionList<T, S extends ResourceSection<T> = ResourceSection<T>>(props: ResourceSectionListProps<T, S>) {
  return <FamilyResourceSectionList<T, S> bottomPadding={140 + IOS_FLOATING_TAB_BAR_SPACE} {...props} />;
}
