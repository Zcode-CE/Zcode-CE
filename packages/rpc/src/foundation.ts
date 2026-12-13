/**
 * Layer 0: 基础设施
 * - IDisposable / DisposableStore: 资源生命周期管理
 * - Event / Emitter: 事件系统
 * - CancellationToken: 取消令牌
 *
 * 这些是整个 IPC 框架的地基，所有上层模块都依赖它们。
 */

// ============================================================================
// Disposable - 资源释放模式
// ============================================================================

export interface IDisposable {
  dispose(): void;
}

export function toDisposable(fn: () => void): IDisposable {
  return { dispose: once(fn) };
}

function once(fn: () => void): () => void {
  let called = false;
  return () => {
    if (!called) {
      called = true;
      fn();
    }
  };
}

/**
 * DisposableStore 收集多个 IDisposable，统一释放。
 * VS Code 里几乎每个类都有一个 DisposableStore 来管理子资源。
 */
export class DisposableStore implements IDisposable {
  private items = new Set<IDisposable>();
  private isDisposed = false;

  add<T extends IDisposable>(item: T): T {
    if (this.isDisposed) {
      console.warn("Adding to a disposed DisposableStore");
      item.dispose();
      return item;
    }
    this.items.add(item);
    return item;
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    for (const item of this.items) {
      item.dispose();
    }
    this.items.clear();
  }
}

// ============================================================================
// Event System - 事件系统
// ============================================================================

/**
 * Event<T> 就是一个函数签名：传入 listener，返回一个 IDisposable 用于取消订阅。
 * 这是整个 IPC 框架中事件流转的核心类型。
 */
export type Event<T> = (listener: (e: T) => void) => IDisposable;

export namespace Event {
  /** 永远不触发的事件 */
  export const None: Event<any> = () => ({ dispose() {} });

  /** 只触发一次就自动取消订阅 */
  export function once<T>(event: Event<T>): Event<T> {
    return (listener) => {
      let fired = false;
      // 上游可在注册返回之前同步发出多帧，此时句柄尚未赋值，先挡住后续帧再补退订。
      let disposable: IDisposable | undefined;
      disposable = event((e) => {
        if (!fired) {
          fired = true;
          disposable?.dispose();
          listener(e);
        }
      });
      if (fired) disposable.dispose();
      return disposable;
    };
  }

  /** 把事件转为 Promise，resolve 后自动取消订阅 */
  export function toPromise<T>(event: Event<T>): Promise<T> {
    return new Promise((resolve) => once(event)(resolve));
  }

  /** 过滤事件 */
  export function filter<T>(event: Event<T>, fn: (e: T) => boolean): Event<T> {
    return (listener) =>
      event((e) => {
        if (fn(e)) {
          listener(e);
        }
      });
  }

  /** 映射事件 */
  export function map<T, R>(event: Event<T>, fn: (e: T) => R): Event<R> {
    return (listener) => event((e) => listener(fn(e)));
  }
}

/**
 * Emitter<T> 是事件的发射器。
 *
 * 关键设计：
 * - onWillAddFirstListener: 首个监听者入集合后触发，允许上游同步发送首帧
 * - onDidRemoveLastListener: 最后一个订阅者离开时触发（释放资源）
 *
 * dispose() 清空监听者，不代替资源所有者执行末次退订。
 */
export class Emitter<T> implements IDisposable {
  private listeners = new Set<(e: T) => void>();
  private snapshot?: readonly ((e: T) => void)[];
  private disposed = false;
  private options?: EmitterOptions;

  constructor(options?: EmitterOptions) {
    this.options = options;
  }

  get event(): Event<T> {
    return (listener: (e: T) => void) => {
      if (this.disposed) {
        return { dispose() {} };
      }

      const isFirst = this.listeners.size === 0;
      this.listeners.add(listener);
      this.snapshot = undefined;

      if (isFirst) {
        try {
          this.options?.onWillAddFirstListener?.();
        } catch (error) {
          // 注册失败时调用者拿不到退订句柄，必须回滚，下一次才能再次启动上游。
          this.listeners.delete(listener);
          this.snapshot = undefined;
          throw error;
        }
      }

      return toDisposable(() => {
        if (!this.listeners.delete(listener)) return;
        this.snapshot = undefined;
        if (this.listeners.size === 0) {
          this.options?.onDidRemoveLastListener?.();
        }
      });
    };
  }

  fire(event: T): void {
    if (!this.listeners.size) return;
    // 回调可能增删监听；同帧仍按开始时的集合分发，集合不变时复用快照。
    const listeners = (this.snapshot ??= Array.from(this.listeners));
    for (const listener of listeners) {
      listener(event);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.snapshot = undefined;
  }
}

interface EmitterOptions {
  onWillAddFirstListener?: () => void;
  onDidRemoveLastListener?: () => void;
}

/**
 * Relay 按需共享一个上游订阅。可先提供输入，也可等延迟通道就绪后再接入。
 */
export class Relay<T> implements IDisposable {
  private source: Event<T> = Event.None;
  private subscription?: IDisposable;
  private generation = 0;
  private readonly emitter = new Emitter<T>({
    onWillAddFirstListener: () => this.connect(),
    onDidRemoveLastListener: () => this.disconnect(),
  });

  readonly event = this.emitter.event;

  set input(event: Event<T>) {
    this.source = event;
    if (this.subscription) {
      this.disconnect();
      this.connect();
    }
  }

  private connect(): void {
    // 首监听者已经登记，直接转发同步首帧；旧轮次即便迟到也不能进入新订阅。
    const generation = ++this.generation;
    const subscription = this.source((value) => {
      if (generation === this.generation) this.emitter.fire(value);
    });
    if (generation === this.generation) this.subscription = subscription;
    else subscription.dispose();
  }

  private disconnect(): void {
    this.generation++;
    const subscription = this.subscription;
    this.subscription = undefined;
    subscription?.dispose();
  }

  dispose(): void {
    this.emitter.dispose();
    this.disconnect();
    this.source = Event.None;
  }
}

/**
 * EventMultiplexer 聚合多个事件源为一个事件。
 * IPCServer 的 getMulticastEvent 用它来聚合所有客户端的同名事件。
 */
export class EventMultiplexer<T> implements IDisposable {
  private readonly emitter = new Emitter<T>();
  private readonly disposables: IDisposable[] = [];

  readonly event = this.emitter.event;

  add(event: Event<T>): IDisposable {
    const d = event((e) => this.emitter.fire(e));
    this.disposables.push(d);
    return d;
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.emitter.dispose();
  }
}

// ============================================================================
// CancellationToken - 取消令牌
// ============================================================================

export interface CancellationToken {
  readonly isCancellationRequested: boolean;
  readonly onCancellationRequested: Event<void>;
}

export namespace CancellationToken {
  export const None: CancellationToken = {
    isCancellationRequested: false,
    onCancellationRequested: Event.None,
  };
}

export class CancellationTokenSource implements IDisposable {
  private _token?: CancellationToken;
  private emitter = new Emitter<void>();
  private _isCancelled = false;

  get token(): CancellationToken {
    if (!this._token) {
      this._token = {
        isCancellationRequested: false,
        onCancellationRequested: this.emitter.event,
      };
    }
    return this._token;
  }

  cancel(): void {
    if (!this._isCancelled) {
      this._isCancelled = true;
      this.emitter.fire();
    }
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
