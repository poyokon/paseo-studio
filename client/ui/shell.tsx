import { type ReactNode, useState } from "react";
import { View } from "react-native";
import { type Palette, ui } from "./tokens";

export function Workspace({
  colors,
  compact,
  navigation,
  inspector,
  inspectorOpen,
  children,
}: {
  colors: Palette;
  compact: boolean;
  navigation: (stacked: boolean) => ReactNode;
  inspector?: ReactNode;
  inspectorOpen?: boolean;
  children: ReactNode;
}) {
  const [width, setWidth] = useState(0);
  const stack = compact || (width > 0 && width < ui.split);
  const wide = !compact && width >= ui.threePanes;
  const show = !!inspector && (inspectorOpen ?? wide);
  const focus = show && !wide;
  const pane = {
    borderWidth: ui.stroke,
    borderColor: colors.border,
    backgroundColor: colors.surface1,
    borderRadius: ui.large,
    minWidth: 0,
    overflow: "hidden" as const,
  };
  return (
    <View
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      style={{ flexDirection: stack ? "column" : "row", gap: ui.md }}
    >
      <View
        style={[
          pane,
          stack ? null : { width: show && wide ? ui.chatRail : ui.rail },
          focus ? { display: "none" } : null,
        ]}
      >
        {navigation(stack)}
      </View>
      <View style={[pane, stack ? null : { flex: 1 }, focus ? { display: "none" } : null]}>{children}</View>
      {show ? (
        <View style={[pane, wide ? { width: ui.inspector } : stack ? null : { flex: 1 }]}>{inspector}</View>
      ) : null}
    </View>
  );
}
