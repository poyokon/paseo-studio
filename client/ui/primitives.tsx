import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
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
  icon,
  dense,
  trailing,
}: {
  colors: Palette;
  label: string;
  hint?: string;
  onPress: () => void;
  primary?: boolean;
  selected?: boolean;
  disabled?: boolean;
  icon?: string;
  dense?: boolean;
  trailing?: string;
}) {
  const ink = disabled ? colors.foregroundMuted : primary ? colors.accentForeground : colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        paddingHorizontal: dense ? ui.sm : ui.md,
        paddingVertical: dense ? ui.xs : ui.sm,
        minHeight: ui.target,
        flexDirection: "row",
        alignItems: "center",
        gap: ui.sm,
        flexShrink: 1,
        borderRadius: ui.medium,
        backgroundColor:
          primary && !disabled ? colors.accent : primary || selected || pressed ? colors.surface2 : undefined,
      })}
    >
      {icon ? (
        <Icon name={icon} size={dense ? 15 : 16} color={dense && !selected ? colors.foregroundMuted : ink} />
      ) : null}
      <View style={{ flexShrink: 1, flexGrow: trailing ? 1 : 0, minWidth: 0 }}>
        <Text
          numberOfLines={dense ? 2 : undefined}
          style={{ fontSize: 14, fontWeight: selected || primary ? "600" : "400", color: ink }}
        >
          {label}
        </Text>
        {hint ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: ui.xs }}>{hint}</Text>
        ) : null}
      </View>
      {trailing ? <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{trailing}</Text> : null}
    </Pressable>
  );
}

export function PaneHeading({
  colors,
  title,
  detail,
  icon,
  children,
}: {
  colors: Palette;
  title: string;
  detail?: string;
  icon: string;
  children?: ReactNode;
}) {
  return (
    <View
      style={{
        minHeight: ui.header,
        paddingHorizontal: ui.md,
        paddingVertical: ui.xs,
        flexDirection: "row",
        alignItems: "center",
        gap: ui.sm,
        borderBottomWidth: ui.stroke,
        borderBottomColor: colors.border,
      }}
    >
      <Icon name={icon} size={17} color={colors.foreground} />
      <Text
        accessibilityRole="header"
        numberOfLines={2}
        style={{ color: colors.foreground, fontSize: 16, flex: 1, fontWeight: "600" }}
      >
        {title}
      </Text>
      {detail ? (
        <Text numberOfLines={1} style={{ maxWidth: "36%", color: colors.foregroundMuted, fontSize: 12 }}>
          {detail}
        </Text>
      ) : null}
      {children}
    </View>
  );
}
