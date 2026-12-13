import McpGuideClient from "./client";

// 部署形态决定 MCP 地址怎么生成：飞牛走统一网关（要登录/访问码），MCP 客户端
// 只能连本机兼容端口；端口和「监听方式是否已放开到所有网卡」只有服务端知道。
export const dynamic = "force-dynamic";

export default function McpGuidePage() {
  const deployTarget = String(process.env.MMH_DEPLOY_TARGET ?? "").trim().toLowerCase();
  const lanDirectEnabled = String(process.env.MMH_LOCAL_TCP_HOST ?? "").trim() === "0.0.0.0";
  const rawPort = process.env.MMH_LOCAL_TCP_PORT || process.env.PORT || "";
  const parsedPort = Number.parseInt(rawPort, 10);

  return (
    <McpGuideClient
      deployTarget={deployTarget}
      lanDirectEnabled={lanDirectEnabled}
      localPort={Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 0}
    />
  );
}
