import type { PluginClientContext } from "@getpaseo/plugin/client";
import { StudioSidebarItem, StudioWorkbenchScreen } from "./client/studio-screen";
import { STUDIO_SCREEN_ID } from "./shared/studio";

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({
    id: STUDIO_SCREEN_ID,
    title: "Paseo Studio",
    Component: StudioWorkbenchScreen,
  });

  const removeSidebarItem = client.addSidebarHeaderItem({
    id: STUDIO_SCREEN_ID,
    title: "Paseo Studio",
    Component: StudioSidebarItem,
  });

  return () => {
    removeSidebarItem();
    removeScreen();
  };
}
