/**
 * 社区 macOS 包使用临时签名、未经公证，默认从 GitHub Releases 手动更新。
 * 发布页存在更新清单不代表签名满足自动更新要求。开发态和自托管更新源保留各自的检查。
 */
export function shouldSkipAutoUpdateCheckOnDarwinRelease(input: {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  updateFeedUrl?: string | null;
}): boolean {
  if (input.platform !== "darwin" || !input.isPackaged) {
    return false;
  }
  return !input.updateFeedUrl?.trim();
}
