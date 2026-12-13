// 0025 的触发器既拦截有删除凭据的会话，也拦截对删除中产物的引用。
// 在连接的写语句边界统一映射，避免各个 Repo 自行解释 SQLite 错误。
import { type DatabaseSync, StatementSync } from "node:sqlite";

/** SQLite 触发器 ABORT 的原文；只在识别时使用，绝不进入用户可见文案。 */
export const SESSION_DELETING_ABORT_MESSAGE = "session-data.deleting";
/** 稳定错误码：UI 按 `zcode.error.<code>` 本地化，不依赖 message 文本。 */
export const SESSION_DELETING_ERROR_CODE = "SESSION_DELETING";

// 只有写语句会触发 before insert/update 触发器；读语句保持原样，免得给读路径加包装开销。
const WRITE_STATEMENT = /^\s*(?:insert|update|delete|replace)\b/i;
const SQLITE_CONSTRAINT_TRIGGER = 1811;
const guardedDatabases = new WeakSet<object>();

export class SessionDeletingError extends Error {
  readonly code = SESSION_DELETING_ERROR_CODE;
  // 命令网关按 reasonCode 透传领域失败，否则持久化拒绝只剩通用 executionFailed。
  readonly reasonCode = this.code;

  constructor(cause: unknown) {
    super(
      "This session or a referenced session is being deleted or has been deleted. " +
        "Changes could not be saved. Check its status in the version that started the deletion, " +
        "or start a new session without those references.",
      { cause },
    );
    this.name = "SessionDeletingError";
  }
}

export function isSessionDeletingAbort(error: unknown): boolean {
  return (
    error instanceof Error &&
    "errcode" in error &&
    error.errcode === SQLITE_CONSTRAINT_TRIGGER &&
    error.message === SESSION_DELETING_ABORT_MESSAGE
  );
}

/** 只换「正在删除」这一种失败，其余 SQLite 错误原样抛出（调用方仍按原语义处理）。 */
export function translateSessionDeletingAbort(error: unknown): unknown {
  return isSessionDeletingAbort(error) ? new SessionDeletingError(error) : error;
}

function guardedMethod<Args extends unknown[], Result>(
  method: (...args: Args) => Result,
): PropertyDescriptor {
  return {
    configurable: true,
    writable: true,
    value(this: unknown, ...args: Args) {
      try {
        return method.apply(this, args);
      } catch (error) {
        throw translateSessionDeletingAbort(error);
      }
    },
  };
}

// 工作流用 INSERT … RETURNING 取序号，真正触发 ABORT 的是 get 而不是 run。
const writeMethods = {
  run: guardedMethod(StatementSync.prototype.run),
  get: guardedMethod(StatementSync.prototype.get),
};

/** 在连接上安装写边界守卫；重复调用是空操作。 */
export function guardSessionStoreWrites(db: DatabaseSync): void {
  if (guardedDatabases.has(db)) return;
  guardedDatabases.add(db);
  const prepare = db.prepare.bind(db);
  Object.defineProperty(db, "prepare", {
    configurable: true,
    writable: true,
    value: (sql: string) => {
      const statement = prepare(sql);
      if (WRITE_STATEMENT.test(sql)) Object.defineProperties(statement, writeMethods);
      return statement;
    },
  });
  Object.defineProperty(db, "exec", guardedMethod(db.exec));
}
