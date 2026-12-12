import { useEffect, useMemo, useSyncExternalStore } from "react";
import { whilePageVisible } from "../lib/visiblePolling";
import { createDeviceInventory } from "../lib/deviceInventory";
import { invokeCommand } from "../lib/tauri";
import type { DeviceDdnsConfig, LanDevice } from "../types";
import { withBoundDevices } from "../utils/devices";

const inventory = createDeviceInventory({
  loadDevices: () => invokeCommand<LanDevice[]>("list_lan_devices"),
  loadConfigs: () =>
    invokeCommand<DeviceDdnsConfig[]>("list_device_ddns_configs"),
});

// The cache outlives its polling subscription when navigating between pages.
export function useDeviceInventory(poll: boolean) {
  const state = useSyncExternalStore(
    inventory.subscribe,
    inventory.getSnapshot,
  );
  useEffect(() => {
    if (poll) return whilePageVisible(inventory.start);
  }, [poll]);
  const devices = useMemo(
    () => withBoundDevices(state.devices, state.configs),
    [state.devices, state.configs],
  );
  return {
    ...state,
    devices,
    refresh: inventory.refresh,
    captureSyncScan: inventory.captureSyncScan,
    refreshConfigs: inventory.refreshConfigs,
  };
}

export type DeviceInventory = ReturnType<typeof useDeviceInventory>;
