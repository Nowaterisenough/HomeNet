import { useEffect, useRef, useState } from "react";
import { Check, Copy, Eye, EyeOff } from "lucide-react";
import NetworkGlobe from "./NetworkGlobe";
import type { RuntimeStatus } from "../types";

interface Props {
  status?: RuntimeStatus;
  stale?: boolean;
  concealed: boolean;
  refreshing: boolean;
  onToggleAddresses: () => void;
}

export default function NetworkAddresses({
  status,
  concealed,
  refreshing,
  onToggleAddresses,
  stale = false,
}: Props) {
  const [copyMessage, setCopyMessage] = useState("");
  const addressesRef = useRef<HTMLDivElement>(null);
  const available = !!status;
  const ipv4 = status?.public_ipv4.trim() ?? "";
  const ipv6 = status?.public_ipv6.trim() ?? "";
  const addresses = [ipv4, ipv6];
  const shown = (ip: string) =>
    concealed && ip ? "•••• •••• ••••" : ip || "—";
  useEffect(() => {
    if (!copyMessage) return;
    const timer = window.setTimeout(() => setCopyMessage(""), 2400);
    return () => window.clearTimeout(timer);
  }, [copyMessage]);
  async function copyAddress(label: string, address: string) {
    try {
      await navigator.clipboard.writeText(address);
      setCopyMessage(`${label} 已复制`);
    } catch {
      setCopyMessage("复制失败，请选中地址手动复制");
    }
  }

  return (
    <>
      <section className="network-hero" aria-label="公网地址">
        <NetworkGlobe refreshing={refreshing} />
        <div className="connection-state">
          <i
            className={
              "status-dot" + (!stale && (ipv4 || ipv6) ? "" : " is-muted")
            }
          />
          <b>
            {ipv4 && ipv6
              ? "双栈网络"
              : ipv4
                ? "IPv4 网络"
                : ipv6
                  ? "IPv6 网络"
                  : available
                    ? "未获取公网地址"
                    : "等待网络状态"}
          </b>
          <button
            type="button"
            aria-label={concealed ? "显示地址" : "隐藏地址"}
            title={concealed ? "显示地址" : "隐藏地址"}
            onClick={() => {
              const block = addressesRef.current;
              onToggleAddresses();
              if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
                block?.animate(
                  [
                    { opacity: 0.25, filter: "blur(4px)" },
                    { opacity: 1, filter: "blur(0px)" },
                  ],
                  { duration: 300, easing: "ease-out" },
                );
            }}
          >
            {concealed ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        </div>
        <div
          ref={addressesRef}
          className={
            "addresses" + (shown(ipv6).length > 24 ? " long-address" : "")
          }
        >
          {addresses.map((ip, i) => {
            const label = "公网 IPv" + (i ? 6 : 4);
            return (
              <div className="address" key={label}>
                <span>{label}</span>
                <div>
                  <output>{shown(ip)}</output>
                  <button
                    disabled={!ip}
                    title={"复制" + label}
                    aria-label={"复制" + label}
                    onClick={() => copyAddress(label, ip)}
                  >
                    {copyMessage === label + " 已复制" ? (
                      <Check size={16} />
                    ) : (
                      <Copy size={15} />
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
      {copyMessage && (
        <div role="status" className="overview-toast">
          {copyMessage}
        </div>
      )}
    </>
  );
}
