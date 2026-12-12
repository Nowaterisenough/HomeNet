import type { DeviceDdnsConfig, LanDevice } from "../types";
import {
  deviceRowId,
  matchingDeviceForConfig,
  normalizeDeviceMac,
  withBoundDevices,
} from "./devices.ts";

const names = new Intl.Collator("zh-CN", { numeric: true });

export function createDevicePickerIndex(
  devices: LanDevice[],
  configs: DeviceDdnsConfig[],
) {
  const devicesWithBindings = withBoundDevices(devices, configs);
  const bound = new Set(
    configs
      .map((config) => matchingDeviceForConfig(config, devicesWithBindings))
      .filter(Boolean),
  );
  const all = devicesWithBindings
    .map((device) => {
      const label = device.hostname || device.display_name || device.mac ||
        device.ipv4[0] || "未命名设备";
      const mac = normalizeDeviceMac(device.mac);
      return {
        id: deviceRowId(device),
        device,
        label,
        bound: bound.has(device),
        address: device.ipv4[0] || device.ipv6[0] || "暂无地址",
        selectable: Boolean(mac),
        mac,
        text: [label, device.mac, ...device.ipv4, ...device.ipv6]
          .join(" ").toLowerCase(),
      };
    })
    .sort(
      (a, b) =>
        Number(b.device.online) - Number(a.device.online) ||
        Number(b.device.source === "local-interface") -
          Number(a.device.source === "local-interface") ||
        names.compare(a.label, b.label) ||
        a.id.localeCompare(b.id),
    );
  const online = all.filter((item) => item.device.online).length;
  return {
    all,
    online,
    search(query: string) {
      if (!query.trim()) return all;
      const terms = query.trim().toLowerCase().split(/\s+/);
      const mac = normalizeDeviceMac(query);
      return all.filter((item) =>
        terms.every((term) => item.text.includes(term)) || Boolean(mac && mac === item.mac),
      );
    },
  };
}

export function devicePickerOptions(
  devices: LanDevice[],
  configs: DeviceDdnsConfig[],
  query = "",
) {
  return createDevicePickerIndex(devices, configs).search(query);
}
