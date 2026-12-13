#!/usr/bin/env node
// 普通 CI 不扫描平台依赖，只校验已登记的输入和分发声明。
import { verifyThirdPartyInventory } from "./third-party-notices.mjs";

try {
  const { inputs } = await verifyThirdPartyInventory();
  if (!process.argv.includes("--quiet")) {
    console.log(`✓ 许可清单新鲜：声明与 ${Object.keys(inputs).length} 个登记输入均匹配`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
