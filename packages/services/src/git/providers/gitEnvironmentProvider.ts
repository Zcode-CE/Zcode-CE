// Modified by ZCode: 复用 Git 二进制探测得到配置覆盖能力，避免每次只读命令额外启动 Git。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { supportsGitConfigCount } from "@zcode/shared/gitReadPolicy";
import {
  DEFAULT_GIT_DISCOVERY_TIMEOUT_MS,
  getGitBinaryCandidates,
  getGitCommandEnv,
} from "../config.js";

export interface GitEnvironmentProvider {
  /** 与 resolveGitBinary 同一次探测得出；版本未知时只能使用传统的 -c。 */
  readonly supportsConfigCount?: boolean;
  resolveGitBinary(): Promise<string | null>;
  createCommandEnv(): NodeJS.ProcessEnv;
}

const exec = promisify(execFile);
const MAX_GIT_VERSION_OUTPUT_BYTES = 4096;

export function createGitEnvironmentProvider(): GitEnvironmentProvider {
  let cachedGitBinaryPromise: Promise<string | null> | null = null;
  let supportsConfigCount = false;

  return {
    get supportsConfigCount() {
      return supportsConfigCount;
    },

    async resolveGitBinary(): Promise<string | null> {
      if (cachedGitBinaryPromise) {
        return await cachedGitBinaryPromise;
      }

      const env = getGitCommandEnv();
      // Git binary 的探测在一次会话里不会频繁变化，
      // 这里缓存第一次探测结果，避免每个 Git RPC 都重复打一遍 `git --version`。
      cachedGitBinaryPromise = (async () => {
        for (const candidate of getGitBinaryCandidates()) {
          try {
            const { stdout } = await exec(candidate, ["--version"], {
              env,
              windowsHide: true,
              timeout: DEFAULT_GIT_DISCOVERY_TIMEOUT_MS,
              maxBuffer: MAX_GIT_VERSION_OUTPUT_BYTES,
            });
            supportsConfigCount = supportsGitConfigCount(stdout);
            return candidate;
          } catch {
            // 一个候选不可用时继续检查其他安装位置。
          }
        }
        return null;
      })();

      return await cachedGitBinaryPromise;
    },

    createCommandEnv(): NodeJS.ProcessEnv {
      return getGitCommandEnv();
    },
  };
}
