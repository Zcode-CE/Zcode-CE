import { constants, createWriteStream, type Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, stat } from "node:fs/promises";
import { arch, platform, release } from "node:os";
import { join, posix } from "node:path";
import { pipeline } from "node:stream/promises";
import { stripVTControlCharacters } from "node:util";
import { ZipFile } from "yazl";
import {
  describeSkippedLogFiles,
  isDiagnosticLogText,
  type LogFileSkipReason,
  LOG_REDACTION_NOTICE_LINES,
  redactLogTextContent,
  ZCODE_VERSION,
  ZCODE_COMMIT,
} from "@zcode/shared";

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

interface FeedbackLogSource {
  directory: string;
  archivePrefix: string;
  exitLogsOnly?: boolean;
}

function decodeDiagnosticLog(buffer: Buffer): string | null {
  try {
    const encoding =
      buffer[0] === 0xff && buffer[1] === 0xfe
        ? "utf-16le"
        : buffer[0] === 0xfe && buffer[1] === 0xff
          ? "utf-16be"
          : "utf-8";
    // 彩色终端日志的 ESC 不是二进制。先剥离 VT 序列，也避免着色把字段名切断。
    const text = stripVTControlCharacters(
      new TextDecoder(encoding, { fatal: true }).decode(buffer),
    );
    return isDiagnosticLogText(text) ? text : null;
  } catch {
    return null;
  }
}

/**
 * 反馈上传唯一归档入口：白名单来源、有界读取、逐文件过共享结构化脱敏，无法安全解码时禁止原文兜底。
 *
 * 脱敏必须与桌面「导出日志」共用 @zcode/shared 的 log-redaction（同一份规则）：
 * 这条链路是自动外发的第二条导出入口，单独维护一份规则迟早与导出日志分叉 —— 既可能漏掉
 * 只有值形态特征的密钥（JWT / sk- / AKIA），也可能像过去那样整行替换 JSONL，连诊断一起丢掉。
 */
export async function createFeedbackDiagnosticArchive(options: {
  sources: readonly FeedbackLogSource[];
  outputRootDir: string;
  now?: () => Date;
  maxTotalBytes?: number;
  onProgress?: (event: { processedBytes: number; totalBytes: number }) => void;
}): Promise<{ path: string; size: number }> {
  const now = options.now?.() ?? new Date();
  // 按本地自然日筛选文件；次日零点由日历计算，兼容夏令时的 23/25 小时日。
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const isToday = (mtimeMs: number) => mtimeMs >= dayStart && mtimeMs < dayEnd;
  await mkdir(options.outputRootDir, { recursive: true });
  const outputDir = await mkdtemp(join(options.outputRootDir, "archive-"));
  const path = join(outputDir, "zcode-diagnostic-logs.zip");
  const entries: Array<{ name: string; data: Buffer }> = [];
  const skippedLogFilesByReason: Partial<Record<LogFileSkipReason, number>> = {};
  const skipLogFile = (reason: LogFileSkipReason) => {
    skippedLogFilesByReason[reason] = (skippedLogFilesByReason[reason] ?? 0) + 1;
  };
  let totalBytes = 0;
  let visited = 0;
  const budget = Math.min(options.maxTotalBytes ?? MAX_TOTAL_BYTES, MAX_TOTAL_BYTES);
  const rejectionReason = (info: Stats): LogFileSkipReason | undefined => {
    if (!info.isFile() || info.nlink !== 1) return "unsafe-path";
    if (!isToday(info.mtimeMs)) return "not-today";
    if (info.size > MAX_FILE_BYTES) return "file-limit";
    if (totalBytes + info.size > budget) return "archive-limit";
  };
  try {
    options.onProgress?.({ processedBytes: 0, totalBytes: 0 });
    for (const source of options.sources) {
      // 不跟随诊断根目录本身的链接；规范化系统目录别名（如 macOS /var）。
      const root = await realpath(source.directory).catch(() => null);
      if (!root || !(await lstat(source.directory).catch(() => null))?.isDirectory()) continue;
      const walk = async (directory: string, prefix: string, depth: number): Promise<void> => {
        if (depth > 4 || visited >= 2000) return;
        const names = await readdir(directory, { withFileTypes: true }).catch(() => []);
        for (const entry of names.sort((a, b) => a.name.localeCompare(b.name))) {
          if (++visited > 2000) return;
          if (entry.isSymbolicLink()) continue;
          const absolutePath = join(directory, entry.name);
          const name = posix.join(prefix, entry.name);
          if (entry.isDirectory() && !source.exitLogsOnly) {
            await walk(absolutePath, name, depth + 1);
            continue;
          }
          if (
            !entry.isFile() ||
            !(source.exitLogsOnly
              ? entry.name.endsWith(".exit.log")
              : /(?:\.log(?:\.\d+)?|\.jsonl|\.ndjson)$/i.test(entry.name))
          )
            continue;
          if ((await realpath(absolutePath).catch(() => null)) !== absolutePath) {
            skipLogFile("unsafe-path");
            continue;
          }
          const info = await lstat(absolutePath).catch(() => null);
          if (!info) {
            skipLogFile("read-failed");
            continue;
          }
          const reason = rejectionReason(info);
          if (reason) {
            skipLogFile(reason);
            continue;
          }
          // O_NOFOLLOW 防止检查后把文件替换为链接；按打开后的 inode 再校验。
          const handle = await open(
            absolutePath,
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
          ).catch(() => null);
          if (!handle) {
            skipLogFile("read-failed");
            continue;
          }
          try {
            const opened = await handle.stat().catch(() => null);
            if (!opened) {
              skipLogFile("read-failed");
              continue;
            }
            const openedReason = rejectionReason(opened);
            if (openedReason || opened.ino !== info.ino || opened.dev !== info.dev) {
              skipLogFile(openedReason ?? "file-changed");
              continue;
            }
            // 日志追加是正常场景：只读打开时确认的长度，后续追加留待下次归档。
            // 不能用 size+1 探测增长并丢弃整份 active 日志；短读则仍保守跳过。
            const bytes = Buffer.alloc(opened.size);
            let length = 0;
            try {
              while (length < bytes.length) {
                const read = await handle.read(bytes, length, bytes.length - length, length);
                if (!read.bytesRead) break;
                length += read.bytesRead;
              }
            } catch {
              skipLogFile("read-failed");
              continue;
            }
            if (length !== opened.size) {
              skipLogFile("file-changed");
              continue;
            }
            const text = decodeDiagnosticLog(bytes);
            if (text === null) {
              skipLogFile("unsupported-text");
              continue;
            }
            const data = Buffer.from(redactLogTextContent(text));
            if (data.length > MAX_FILE_BYTES || totalBytes + data.length > budget) {
              skipLogFile("redacted-size-limit");
              continue;
            }
            entries.push({ name, data });
            totalBytes += Math.max(length, data.length);
          } finally {
            await handle.close();
          }
        }
      };
      await walk(root, source.archivePrefix, 0);
    }
    const zip = new ZipFile();
    const output = createWriteStream(path, { mode: 0o600 });
    // pipeline 同时监听 ZIP 和输出错误，失败统一清理本次目录。
    const writing = pipeline(zip.outputStream, output);
    for (const entry of entries) zip.addBuffer(entry.data, entry.name);
    zip.addBuffer(
      Buffer.from(
        [
          "ZCode diagnostic logs",
          `timestamp: ${now.toISOString()}`,
          `appVersion: ${ZCODE_VERSION}`,
          `commit: ${ZCODE_COMMIT}`,
          `node: ${process.version}`,
          `os: ${platform()} ${release()} (${arch()})`,
          `includedLogFiles: ${entries.length}`,
          `skippedLogFiles: ${Object.values(skippedLogFilesByReason).reduce((sum, count) => sum + count, 0)}`,
          `skippedLogFilesByReason: ${JSON.stringify(skippedLogFilesByReason)}`,
          "Scope: diagnostic text log files modified today (local time); every file passes through the structured redaction described below.",
          ...LOG_REDACTION_NOTICE_LINES,
          describeSkippedLogFiles(skippedLogFilesByReason),
        ].join("\n"),
      ),
      "about.txt",
    );
    zip.end();
    await writing;
    const { size } = await stat(path);
    options.onProgress?.({ processedBytes: size, totalBytes: size });
    return { path, size };
  } catch (error) {
    await rm(outputDir, { recursive: true, force: true });
    throw error;
  }
}
