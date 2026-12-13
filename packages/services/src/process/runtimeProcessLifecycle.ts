/** 仅供宿主登记和注销受管进程。异常摘要由进程管理器写入本地日志。 */
export interface RuntimeProcessLifecycleReporter {
  onSpawn(event: { pid: number; provider: string; workspacePath: string; startedAt: number }): void;
  onExit(event: { pid: number }): void;
}

export interface RuntimeTaskCountChangedEvent {
  runningTaskCount: number;
}

export interface RuntimeTaskReporter {
  onRunningTaskCountChanged(event: RuntimeTaskCountChangedEvent): void;
}
