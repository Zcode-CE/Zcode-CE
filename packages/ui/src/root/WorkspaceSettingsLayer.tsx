import { useEffect, type ComponentProps } from "react";
import type { IServiceAccessor } from "@zcode/services";
import { SettingsPage } from "@/SettingsPage.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

export function WorkspaceSettingsLayer({
  workspaceScopedServices,
  ...settingsProps
}: ComponentProps<typeof SettingsPage> & { workspaceScopedServices: IServiceAccessor }) {
  useEffect(() => {
    logger.info("[Root] settings layer mounted");
    return () => {
      logger.info("[Root] settings layer unmounted");
    };
  }, []);

  return (
    <div className="absolute inset-0 z-10">
      <ServiceProvider services={workspaceScopedServices}>
        <SettingsPage {...settingsProps} />
      </ServiceProvider>
    </div>
  );
}
