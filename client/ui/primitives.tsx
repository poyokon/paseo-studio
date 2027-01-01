import { Pressable, Text, View } from "react-native";
import { type Palette, ui } from "./tokens";

export function Action({
  colors,
  label,
  hint,
  onPress,
  primary,
  selected,
  disabled,
}: {
  colors: Palette;
  label: string;
  hint?: string;
  onPress: () => void;
  primary?: boolean;
  selected?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        paddingHorizontal: ui.md,
        paddingVertical: ui.sm,
        minHeight: ui.target,
        justifyContent: "center",
        flexShrink: 1,
        borderRadius: ui.medium,
        backgroundColor:
          primary && !disabled
            ? colors.accent
            : selected || pressed || (primary && disabled)
              ? colors.surface2
              : undefined,
      })}
    >
      <Text
        style={{
          fontSize: 14,
          fontWeight: selected || primary ? "600" : "400",
          color: disabled ? colors.foregroundMuted : primary ? colors.accentForeground : colors.foreground,
        }}
      >
        {label}
      </Text>
      {hint ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: ui.xs }}>{hint}</Text>
      ) : null}
    </Pressable>
  );
}

export function PaneHeading({ colors, title, detail }: { colors: Palette; title: string; detail?: string }) {
  return (
    <View
      style={{
        minHeight: ui.header,
        paddingHorizontal: ui.lg,
        paddingVertical: ui.sm,
        flexDirection: "row",
        alignItems: "center",
        gap: ui.sm,
        borderBottomWidth: ui.stroke,
        borderBottomColor: colors.border,
      }}
    >
      <Text
        accessibilityRole="header"
        numberOfLines={1}
        style={{ color: colors.foreground, fontSize: 16, flex: 1, fontWeight: "600" }}
      >
        {title}
      </Text>
      {detail ? (
        <Text numberOfLines={1} style={{ maxWidth: "45%", color: colors.foregroundMuted, fontSize: 12 }}>
          {detail}
        </Text>
      ) : null}
    </View>
  );
}
