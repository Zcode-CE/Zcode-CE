import {
  createUnsupportedModelInputMediaText,
  getUnsupportedModelInputMediaKind,
  type ModelFileContentBlock,
  type ModelInputFormat,
  type ModelMessageContentBlock,
} from "@zcode/contracts";

export function unsupportedInputMediaText(
  block: ModelMessageContentBlock,
  inputFormat: ModelInputFormat | undefined,
): string | undefined {
  if (!inputFormat) return undefined;
  const unsupportedKind = getUnsupportedModelInputMediaKind(block, inputFormat);
  return unsupportedKind ? createUnsupportedModelInputMediaText(block, unsupportedKind) : undefined;
}

export function dataUrlToDataContent({
  dataUrl,
  mediaType,
}: Pick<ModelFileContentBlock, "dataUrl" | "mediaType">): { mediaType: string; data: string } | undefined {
  if (!dataUrl) return undefined;
  const commaIndex = dataUrl.indexOf(",");
  if (dataUrl.slice(0, "data:".length).toLowerCase() !== "data:" || commaIndex < 0) {
    return undefined;
  }
  const headerParts = dataUrl.slice("data:".length, commaIndex).split(";");
  if (!headerParts.shift()?.trim() || headerParts.at(-1)?.trim().toLowerCase() !== "base64") {
    return undefined;
  }
  const data = dataUrl.slice(commaIndex + 1);
  if (data.length === 0) return undefined;
  // SDK 按精确的 MIME 字符串匹配 PDF，否则拒绝请求或跳过工具附件。
  // 类型仍以经过能力校验的块声明为准，不能由 Data URL 改写。
  return { mediaType: mediaType.split(";", 1)[0]!.trim().toLowerCase(), data };
}
