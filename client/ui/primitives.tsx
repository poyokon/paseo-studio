import { usePaneSize } from "./pane-size";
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
  expanded,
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
  expanded?: boolean;
  disabled?: boolean;
  icon?: string;
  dense?: boolean;
  trailing?: string;
}) {
  const size = usePaneSize();
  const ink = disabled ? colors.foregroundMuted : primary ? colors.accentForeground : colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, selected, expanded }}
      aria-expanded={expanded}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        paddingHorizontal: dense ? ui.sm : ui.md,
        paddingVertical: dense ? ui.xs : ui.sm,
        minHeight: size.target,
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
        <Icon
          name={icon}
          size={dense ? size.icon : size.icon + 1}
          color={selected || icon === "CircleCheck" ? colors.accent : dense ? colors.foregroundMuted : ink}
        />
      ) : null}
      <View style={{ flexShrink: 1, flexGrow: trailing ? 1 : 0, minWidth: 0 }}>
        <Text
          numberOfLines={dense && expanded === undefined ? 2 : undefined}
          style={{
            fontSize: expanded === undefined ? size.body : size.caption,
            fontWeight: selected || primary ? "600" : "400",
            color: expanded === undefined ? ink : colors.foregroundMuted,
          }}
        >
          {label}
        </Text>
        {hint ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: size.caption, marginTop: ui.xs }}>
            {hint}
          </Text>
        ) : null}
      </View>
      {trailing ? (
        <Text style={{ fontSize: size.caption, color: colors.foregroundMuted }}>{trailing}</Text>
      ) : null}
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
  const size = usePaneSize();
  return (
    <View
      style={{
        minHeight: size.header,
        paddingHorizontal: ui.md,
        paddingVertical: ui.xs,
        flexDirection: "row",
        alignItems: "center",
        gap: ui.sm,
        borderBottomWidth: ui.stroke,
        borderBottomColor: colors.border,
      }}
    >
      <Icon name={icon} size={size.icon + 2} color={colors.foreground} />
      <Text
        accessibilityRole="header"
        numberOfLines={2}
        style={{ color: colors.foreground, fontSize: size.title, flex: 1, fontWeight: "600" }}
      >
        {title}
      </Text>
      {detail ? (
        <Text
          numberOfLines={1}
          style={{ maxWidth: "36%", color: colors.foregroundMuted, fontSize: size.caption }}
        >
          {detail}
        </Text>
      ) : null}
      {children}
    </View>
  );
}
