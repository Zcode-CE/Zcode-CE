# workspace-maintenance

工作区显示与数据清理（[工作区注册表 §2.5](../../../../docs/development/workspace-registry.md#25-工作区移除与删除数据清理)）。

单元 = `workspaceKey`（`workspaceIdentity?.trim() || workspacePath`），不建 project 表。

## 服务命令和所有者

- `measureWorkspace(ref)`：纯读。返回每项计数（驱动确认框与测试）、`running`、以及**不删项及原因**。
- `purgeWorkspace(ref)`：只清理下表中的本机数据，不可撤销。凡 `workspaceIdentity` 去空白后非空，
  服务拒绝执行，不能靠 UI 隐藏按钮代替。**注册表行最后删**，中途异常保留入口供重试。
- `removeWorkspaceFromList(ref)`：按键写宿主隐藏偏好；不删注册表行、任务、标签或授权。
- `restoreWorkspaceToList(ref)`：只从成功的显式打开入口调用；清除该键的隐藏偏好。
  恢复窗口、被动枚举、切换标签和索引回填不得调用。

```text
移除 / 重开 → setting.json 的 hiddenWorkspaceKeys（单键合并）→ 广播失效
任务索引登记 + 宿主隐藏键 → 注册表可见快照 → 桌面持续接收通知、Web 重连重读
```

设置服务是偏好的唯一写入方；不在任务索引 0005 保存偏好。失效通知只触发重读，不广播设置内容。
旧读的成功和失败不得覆盖刷新或换连接后的新快照。

## 清理清单

| 项                                                     | 位置                                    | 可删           |
| ------------------------------------------------------ | --------------------------------------- | -------------- |
| tasks / automations / automation_runs / off_peak_tasks | `tasks-index.sqlite`（`workspace_key`） | 是             |
| task_group_members + 因此变空的组 + 组的排序记录       | 同上                                    | 是             |
| 旧版任务快照                                           | `v2/sessions/<workspaceHash>`           | 是             |
| 检查点                                                 | `v2/checkpoints/<workspaceHash>`        | 是             |
| 展示名 / 附加目录 / 上次活动任务 / 隐藏偏好            | AppSettings（键 = workspaceKey）        | 是             |
| workspace_registry 行                                  | `tasks-index.sqlite`                    | 是（**最后**） |

**不删**（measure 里逐条列原因，结果里不伪装成已完成）：

- CLI 会话库（`~/.zcode/cli/db/db.sqlite`）：CLI 自有库，注册表当前不从它枚举（`node.ts` 未传 `extraEntries`）。
- 子代理 transcript（CLI agent 目录）：按会话 id 组织，本机没有 workspace→会话目录的权威映射。
- 记忆文件：位于**用户工作区目录内**（`<workspace>/memory`），删它等于删用户仓库里的文件。
- 工作区 MCP 信任和 Hook 信任：清理数据不等于撤权，二者由各自的授权入口管理。`mcpTrust` 和 `hookTrust` 都只在 `skipped` 中列出。

## 不变量

- 运行中的工作区拒绝删除（运行态由 `activity` 端口给出），不提供强制删除。
  判定只看 CE 真实列：`tasks.task_status = 'running'`、`off_peak_tasks.status = 'running' OR claim_running = 1`、
  `automations.running = 1`。**不得引用上游专属列**（如 `off_peak_tasks.dispatch_status`，CE 没有该列）。
- 所有 SQL 的列名以真实迁移建出的库为准；`packages/services/test/workspaceMaintenance.test.ts` 用
  `runTasksDatabaseMigrations` 建库验证，禁止手写 `CREATE TABLE` 充当 schema 事实。
- 指向同一任务库的窗口互斥清理，直到删除后复测结束。已接受的清理不因窗口关闭而取消。
- 清理和移除写本地审计记录（不上报）。操作抛错时不报告完成；正常返回 `deleted`（本次）
  和 `remaining`（删后复测），只有剩余计数全零才算完成。中断后可幂等重试。
