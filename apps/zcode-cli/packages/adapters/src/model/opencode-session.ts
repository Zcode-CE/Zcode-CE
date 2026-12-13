// Modified by ZCode: 对齐 zai-org/ZCode 82a618d4 的 OpenCode Go 统一入口。
const OPENCODE_ROOT_DOMAIN = "opencode.ai";
const OPENCODE_GO_PATH = "/zen/go/v1";
// Go 统一入口缺少会话头会拒绝请求；必须匹配完整路径段，以免把头发给 Zen 的 /inference/google。
const OPENCODE_GO_INFERENCE_PATH = "/inference/go";

export function isOpenCodeGoBaseUrl(baseURL: string | undefined): boolean {
  const trimmed = baseURL?.trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    const hostname = url.hostname.toLowerCase();
    const path = url.pathname.replace(/\/+$/u, "").toLowerCase();
    return (
      (hostname === OPENCODE_ROOT_DOMAIN || hostname.endsWith(`.${OPENCODE_ROOT_DOMAIN}`)) &&
      (path === OPENCODE_GO_PATH ||
        path === OPENCODE_GO_INFERENCE_PATH ||
        path.startsWith(`${OPENCODE_GO_INFERENCE_PATH}/`))
    );
  } catch {
    return false;
  }
}
