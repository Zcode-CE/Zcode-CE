export const SVG_DATA_PREFIX = "data:image/svg+xml;charset=utf-8,";

/** 只解码预览组件生成的两种图片地址，不请求外部资源，也不解析 SVG DOM。 */
export function dataUrlBytes(
  dataUrl: string,
): { bytes: Uint8Array<ArrayBuffer>; mediaType: string } | null {
  try {
    // SVG 预览用百分号编码而不是 base64；套用位图解码会让保存总是失败。
    if (dataUrl.startsWith(SVG_DATA_PREFIX)) {
      const svg = decodeURIComponent(dataUrl.slice(SVG_DATA_PREFIX.length));
      return svg ? { bytes: new TextEncoder().encode(svg), mediaType: "image/svg+xml" } : null;
    }
    const match = /^data:(image\/[^;,]+)(?:;charset=[^;,]+)?;base64,(.+)$/iu.exec(dataUrl);
    if (!match?.[1] || !match[2]) return null;
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return { bytes, mediaType: match[1] };
  } catch {
    return null;
  }
}
