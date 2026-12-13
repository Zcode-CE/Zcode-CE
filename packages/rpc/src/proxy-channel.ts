/** Layer 5: 按名称把服务方法和事件映射到 channel.call / channel.listen。 */
import {
  type DisposableStore,
  Event,
  type IDisposable,
  Relay,
  toDisposable,
} from "./foundation.js";
import type { IChannel, IServerChannel } from "./channels.js";

// ============================================================================
// ProxyChannel
// ============================================================================

export namespace ProxyChannel {
  /**
   * 服务端：把一个 service 对象自动包装为 IServerChannel
   *
   * 约定：
   * - 以 on + 大写字母开头的属性视为事件 (如 onDidChange)
   * - 以 onDynamic + 大写字母开头的视为动态事件（方法，调用后返回事件）
   * - 其他方法视为 RPC 方法
   */
  export function fromService<TContext>(
    service: unknown,
    disposables?: DisposableStore,
  ): IServerChannel<TContext> {
    const handler = service as { [key: string]: unknown };

    // 普通属性和 Proxy 的延迟属性走同一路径，读取事件时不订阅服务。
    const eventMap = new Map<string, Event<unknown>>();
    const active = disposables && new Set<IDisposable>();
    let closed = false;
    if (disposables && active) {
      disposables.add({
        dispose() {
          closed = true;
          eventMap.clear();
          for (const subscription of active) subscription.dispose();
        },
      });
    }

    function scoped<T>(event: Event<T>): Event<T> {
      if (!active) return event;
      return (listener) => {
        if (closed) return Event.None(listener);
        const upstream = event((value) => {
          if (!closed) listener(value);
        });
        // 仅保留活跃监听，不能让长寿命的 store 累积每次退订后的句柄。
        const subscription = toDisposable(() => {
          active.delete(subscription);
          upstream.dispose();
        });
        // 同步首帧中可能已经销毁了作用域。
        if (closed) subscription.dispose();
        else active.add(subscription);
        return subscription;
      };
    }

    return {
      listen<T>(_ctx: TContext, event: string, arg?: unknown): Event<T> {
        if (closed) return Event.None;
        const cached = eventMap.get(event);
        if (cached) return cached as Event<T>;

        const target = handler[event];
        if (!isEvent(event) || typeof target !== "function") {
          throw new Error(`Event not found: ${event}`);
        }
        if (isDynamicEvent(event)) {
          // 动态事件的参数标识具体资源，不能按名称复用其他终端或任务的订阅。
          return scoped<T>(target.call(handler, arg));
        }

        const relay = new Relay<unknown>();
        relay.input = target.bind(handler);
        const shared = scoped(relay.event);
        eventMap.set(event, shared);
        return shared as Event<T>;
      },

      call<T>(_ctx: TContext, command: string, args?: unknown[]): Promise<T> {
        const target = handler[command];
        if (typeof target === "function") {
          return Promise.resolve(target.apply(handler, args));
        }
        throw new Error(`Method not found: ${command}`);
      },
    };
  }

  /**
   * 客户端：把一个 IChannel 包装成类型安全的 service 对象
   *
   * 利用 ES6 Proxy 拦截所有属性访问：
   * - 访问 on* → channel.listen(propKey)
   * - 访问其他 → 返回一个函数，调用时变成 channel.call(propKey, args)
   */
  export function toService<T extends object>(
    channel: IChannel,
    options?: { context?: unknown },
  ): T {
    return new Proxy({} as T, {
      get(target: T, propKey: PropertyKey, receiver: object) {
        // React 开发态、日志工具和浏览器运行时会探测对象的 Symbol / then 等内置属性。
        // 之前这里把所有未知属性都强行当成 RPC 成员处理，读取 Symbol.toStringTag 会直接抛错，
        // 读取 then 还会把普通 service 误判成 thenable，导致远程 workspace 在选目录后重渲染时炸掉。
        // 这类运行时探测属性应该回退到普通对象语义，而不是走 RPC。
        if (typeof propKey === "symbol") {
          return Reflect.get(target as object, propKey, receiver);
        }

        if (typeof propKey === "string") {
          if (propKey === "then") {
            return undefined;
          }

          // 动态事件
          if (isDynamicEvent(propKey)) {
            return (arg: unknown) => channel.listen(propKey, arg);
          }

          // 普通事件
          if (isEvent(propKey)) {
            return channel.listen(propKey);
          }

          // 方法调用
          return async (...args: unknown[]) => {
            // 可选：注入 context 作为第一个参数
            const methodArgs = options?.context !== undefined ? [options.context, ...args] : args;
            return channel.call(propKey, methodArgs);
          };
        }

        return Reflect.get(target as object, propKey, receiver);
      },
    });
  }
}

// ============================================================================
// 辅助函数
// ============================================================================

/** 匹配 onXxx 事件命名约定 */
function isEvent(name: string): boolean {
  return (
    name.length >= 3 &&
    name[0] === "o" &&
    name[1] === "n" &&
    name.charCodeAt(2) >= 65 && // A
    name.charCodeAt(2) <= 90
  ); // Z
}

/** 匹配 onDynamicXxx 动态事件命名约定 */
function isDynamicEvent(name: string): boolean {
  return (
    name.length >= 10 &&
    name.startsWith("onDynamic") &&
    name.charCodeAt(9) >= 65 &&
    name.charCodeAt(9) <= 90
  );
}
