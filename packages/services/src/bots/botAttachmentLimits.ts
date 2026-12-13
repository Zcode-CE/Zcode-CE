// 入站附件与 HTTP 回调体积预算共用。保持无依赖，避免 @zcode/services 浏览器入口引入 Node 下载模块。
// 调整任一上限时，同步核算 packages/server 的 BOT_INGRESS_MAX_BODY_BYTES（含 base64 膨胀）。
export const BOT_MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const BOT_MAX_ATTACHMENT_SIZE_BYTES = 5 * 1024 * 1024;
