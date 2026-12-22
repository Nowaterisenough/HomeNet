import { Channel } from "@tauri-apps/api/core";
import { useState } from "react";
import { LoaderCircle } from "lucide-react";

const stages = {
  waiting: ["等待签发", 4],
  order: ["正在创建订单", 14],
  verify: ["正在验证域名", 34],
  dns: ["等待 DNS 记录生效", 34],
  issue: ["正在申请证书", 67],
  store: ["正在保存证书", 83],
  reload: ["正在加载新证书", 95],
} as const;
type Stage = keyof typeof stages;

export function useCertificateProgress() {
  const [stage, setStage] = useState<Stage>("waiting");
  function channel() {
    setStage("waiting");
    return new Channel<Stage>((s) => {
      if (Object.prototype.hasOwnProperty.call(stages, s)) setStage(s);
    });
  }
  return { stage, channel };
}
export function CertificateProgress({ stage }: { stage: Stage }) {
  const [label, width] = stages[stage];
  return (
    <div className="cert-progress" role="status">
      <LoaderCircle size={16} className="spinning" />
      {label}
      <div>
        <i style={{ width: width + "%" }} />
      </div>
    </div>
  );
}
