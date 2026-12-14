# 数据与配置

## 数据目录

| 默认路径                       | 内容                              | 路径由谁决定                   |
| ------------------------------ | --------------------------------- | ------------------------------ |
| `~/.zcode/v2/`                 | 设置、凭据、任务索引和设备标识    | 服务的数据根                   |
| `~/.zcode/cli/db/db.sqlite`    | Agent 会话库                      | CLI 的 `storage.sessionDbPath` |
| `~/.config/ZCode-CE/`（Linux） | Electron 运行时状态、缓存和进程锁 | `runtimeApplicationName`       |

服务的数据根按 `setDataBaseDir()`、`ZCODE_DATA_BASE_DIR`、用户主目录的顺序选择。它不会改写 CLI 默认会话库的位置。独立运行 CLI 可用 `ZCODE_SESSION_DB_PATH` 指定会话库。备份时按实际路径同时保存会话库和任务索引；只复制索引不能恢复会话内容。

更改应用名不隔离上述业务数据。同一用户运行多个版本时，先确认各自的数据路径和[会话库版本](#会话库版本与回退)。容器用户的主目录和服务数据根均为 `/data`，见 [Docker 备份与恢复](headless-server-docker.md#4-备份与恢复)。

### 更改服务数据目录与清除数据

桌面设置中的「数据存储路径」选择的是父目录。服务数据放在它的 `.zcode/v2/` 下，启动设置 `setting.json` 始终留在用户主目录的 `.zcode/v2/`。更改目录不会迁移独立 CLI 会话库、工作区文件或 Electron 浏览器数据。

先退出共用目录的其他实例和 CLI，停止 Web 服务并结束运行中的任务。选择空目标；如果要回到主目录，先在应用退出时备份并移走其中的旧数据，保留启动设置。源和目标不得重叠，不能用链接替换 `.zcode` 或 `v2`。

```mermaid
sequenceDiagram
    participant U as 用户
    participant M as 桌面主进程
    participant H as Host 与调度器
    participant S as 服务数据
    U->>M: 选择目录或请求清除
    M->>U: 显示实际路径、影响范围和重启提示
    U->>M: 确认（取消则结束）
    M->>H: 停止新写入，等待退出
    H-->>M: 正常退出（失败或超时则不操作数据）
    alt 切换目录
        M->>S: 复制到暂存目录，做 SQLite 一致快照
        M->>S: 在目标路径验证凭据和密钥
        M->>S: 原子更新启动设置
    else 清除数据
        M->>S: 清除当前服务目录及应用和套餐页的站点数据
    end
    M->>M: 重启并按启动设置打开数据
```

- 取消不清除任何分区。清除只针对确认框中显示的服务目录和两个站点分区；如果当前使用主目录，其中的设置也会删除。不会清除系统凭据库、其他数据根或独立 CLI 会话库。删除中途失败可能只完成部分清理，以错误提示为准。
- 切换保留源目录，不合并已有目标。空间不足、SQLite 损坏、凭据无法解密、目标密钥冲突或提交前中断时，原指针仍有效。重启后按 `setting.json` 确认当前目录，再检查目标及同级暂存目录；不要把未完成的副本混入原数据。先恢复系统凭据库访问或改用空目标再重试。
- 切换时先同步快照文件和目录项，再同步启动设置临时文件，替换后同步父目录。替换后同步失败不能假定已回退；保留新旧两套数据，重启核对生效的目录。平台不支持目录同步时不能保证断电后目录项仍在；进程崩溃测试不代表物理断电验证。
- 服务端普通设置写入不能更改数据根。仅桌面主进程能在确认和停写后提交，Web 设置不提供此操作。主进程无法代替用户停止其他版本或独立启动的进程。

### Electron 运行时目录：由运行时应用名决定，不由 `productName` 决定

Electron 的 `userData` 目录**不是**直接取打包配置里的 `productName`，而是由 main 进程启动时显式设置的运行时应用名决定：

```
packages/desktop/src/main/desktopRuntimeEnv.ts
  runtimeApplicationName = ZCODE_DESKTOP_APPLICATION_NAME ?? (开发态 "ZCode Dev" / Preview "ZCode-CE Preview" / 正式 "ZCode-CE")
  runtimeUserDataPath    = ZCODE_DESKTOP_USER_DATA_DIR ?? join(app.getPath("appData"), runtimeApplicationName)

packages/desktop/src/main/index.ts
  app.setName(runtimeApplicationName)
  app.setPath("userData", runtimeUserDataPath)
```

这是一个**独立于打包身份的字符串**，当前取值为：

| 运行态          | `runtimeApplicationName` | Electron `userData`          |
| --------------- | ------------------------ | ---------------------------- |
| 正式（打包）    | `ZCode-CE`               | `~/.config/ZCode-CE`         |
| Preview（打包） | `ZCode-CE Preview`       | `~/.config/ZCode-CE Preview` |
| 开发（未打包）  | `ZCode Dev`              | `~/.config/ZCode Dev`        |

也可用 `ZCODE_DESKTOP_APPLICATION_NAME` 环境变量显式覆盖。

**为什么要用 `ZCode-CE` 而不是 `ZCode`**：

1. **并存安装**：Electron 用应用名做 `requestSingleInstanceLock` 的身份。若与官方版同名，先启动的那个会拦下另一个，两者无法同时运行。
2. **缓存隔离**：不同版本的 Electron 运行时状态分开存放。业务数据是否共用取决于上表中的实际路径。

> 修改 `desktop-product-identity.mjs` 的 `productName` / `appId` **不会**自动改变 `~/.config/<name>` 的取值 —— 那由 `desktopRuntimeEnv.ts` 的 `runtimeApplicationName` 单独决定。两者需要一起改。

## `~/.zcode/v2/` 内容清单

| 路径                                           | 内容                                                                                      | 可重建 | 备份优先级     |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- | ------ | -------------- |
| `credentials.json`                             | 账号凭据与 OAuth token（**权限 600**，值为 `enc:v2:` 密文；主密钥**不在本文件里**）       | 否     | **最高**       |
| `credential-secret`                            | 本机主密钥兜底（**权限 600**；只有系统凭据库不可用时才生成，43 字符）                     | 否     | **与凭据同批** |
| `credential-source`                            | 系统凭据库绑定标记（`os`），与密文一起保留；删除标记不能解开已有密文                      | 否     | **与凭据同批** |
| `setting.json`                                 | 主目录中的启动设置，含数据根、代理和模型选择                                              | 否     | **高**         |
| `tasks-index.sqlite`                           | 任务索引（会话列表、分组、置顶、闲时任务）                                                | 否     | **高**         |
| `config.json`                                  | Provider 配置（连接信息、模型映射）                                                       | 否     | **高**         |
| `model-providers.json`、`provider_config.json` | 模型供应商配置与凭据                                                                      | 否     | **高**         |
| `onboarding-record.json`                       | 引导记录（设备锚点 + 用户条目）                                                           | 否     | 中             |
| `telemetry-state.json`                         | **设备身份**（`deviceMid`）。文件名是历史命名，只承载设备身份                             | 否     | **高**         |
| `sessions/`                                    | 旧版任务快照（`{workspaceHash}/{taskId}.json`）。仅遗留路径仍在使用，新装机器上可能不存在 | 否     | 中             |
| `checkpoints/`                                 | 会话检查点与工具输出（体积最大，本机实测 78 MB）                                          | 是     | 低             |
| `logs/`                                        | main / host 日志，按日切分（本机实测 62 MB）                                              | 是     | 低             |
| `crash/`                                       | 崩溃本地归档（`live/` 暂存、`archive/` 归档）                                             | 是     | 低             |
| `runtime/`、`locks/`、`certs/`                 | 运行时状态、文件锁、自签 CA                                                               | 是     | 低             |
| `acp-auth/`、`acp-config/`                     | ACP 客户端认证与配置                                                                      | 否     | 中             |

`deviceMid` 的**文件名必须保持 `telemetry-state.json`**：CLI、Desktop、远端 server 三端共用同一
路径与字段，改名等于重置设备身份，`X-Device-Mid` 计费头随即丢失、权益领取失败。该文件由
`packages/services/src/device/deviceMid.ts` 用文件锁保护，**不要手工编辑**。

## 配置与凭据文件锁

写入方先创建锁目录并登记唯一的 owner，再更新文件。只有 owner 已退出，或无有效 owner 的锁超过宽限期时，等待方才能回收旧锁。达到等待上限后不再回收。

Linux 写入方还记录 `/proc/<pid>/stat` 的进程启动时刻。崩溃后即使 PID 被复用，只要启动时刻不同，下一次写入也能回收旧锁。旧锁或无法读取启动时刻时只按 PID 判断；等待超时不能证明持锁方已退出。不要让不同 PID 命名空间的进程同时写同一个数据目录。

Windows 删除目录期间，另一个写入方的 `mkdir` 可能暂时返回 `EPERM` 或 `EACCES`。仅这一步复用锁的等待预算，不据此删除目录；禁用重试或耗尽预算时返回权限错误。其他平台或登记 owner 时的权限错误直接返回。

## 系统凭据库原生模块的随包边界

密钥由 `packages/shared/src/credential-security/nativeKeyring.ts` 惰性 import 的
`@napi-rs/keyring`（2.1.2，原生 NAPI）读写。它随哪些产物分发，决定了同一台机器上谁能解出
`enc:v2:os:` 密文：

| 产物                               | 原生模块                                                             |
| ---------------------------------- | -------------------------------------------------------------------- |
| 桌面安装包（main / Host）          | 主包在 `app.asar`，只有目标平台变体的 `.node` 在 `app.asar.unpacked` |
| 桌面内置 agent（`resources/glm`）  | 主包 + 目标平台变体，落 `resources/glm/node_modules/@napi-rs/`       |
| 无头分发包（npm `zcode-ce`、远端） | 不带（无 `node_modules` 落点）→ `stage=load`，只能靠显式配置的密钥   |

内置 agent 必须带同一份模块：Host 把目录绑定到系统凭据库后，agent 若加载不到它就只能报
`CREDENTIAL_SECURE_STORAGE_UNAVAILABLE`，不会回退到文件密钥。安装包里只保留目标平台变体
（prune 与 asarUnpack 规则见 `packages/desktop/scripts/desktop-native-package-policy.mjs`）。

Linux 固定 `secret-service`。没有 DBus 会话（典型的无头/SSH 场景）时原生调用失败被归到
`stage=load`，由失败矩阵决定回退还是拒绝，而不是让进程崩溃。

## 任务索引启动

Host 在切换 WAL 前校验任务索引账本，取得写锁后复查。迁移、维护和连接关闭都成功才报告就绪。多步失败时保留首个错误；仅关闭失败也会中止启动。关闭失败不会撤销已提交的迁移。

官方版和 CE 共用数据目录时，任务索引可能包含官方 `0006_task_group_admissions`。CE [校验已有记录和表结构](../development/workspace-registry.md#8-存储与升级)后保留分组信息。若仍提示格式不兼容，请复制诊断信息，退出所有实例，备份整个目录并使用兼容版本。不要删除迁移记录或重建 `tasks-index.sqlite`，否则可能丢失置顶和分组。

## 会话库版本与回退

CE 启动时将会话库升级到 `0027_session_owner_project_path`。会话和删除凭据分别新增可空的所属项目路径；不批量认领历史会话。详见[会话归属与删除预检](../development/project-model.md#6-会话归属与删除预检)。未知的更高版本在写入前报 `schema_too_new`。

**只支持 0026 的旧版本不能打开升级后的库。** 比较不同版本时使用独立数据目录。

升级前先停止所有写入进程，保留完整数据目录并另存摘要。自动迁移备份只覆盖会话库，包含已提交的 WAL 数据；快照、完整性检查或摘要写入失败时不继续升级。不能用它代替完整离线备份。

回退时退出所有版本，在独立空目录核对升级前备份的摘要、迁移版本和 `PRAGMA quick_check`，再用对应的旧版本打开验证。不要混入新版的 WAL/SHM，不要改迁移账本。备份后的写入不会合并，升级后新加密的凭据不保证能被旧版读取。

### 会话无法写入（`SESSION_DELETING`）

当前会话、父会话或所引用的产物可能涉及另一版本发起的删除。即使删除已结束，留下的删除记录也可能继续阻止写入。请先另存未发送的文本，在发起删除的版本中核对状态。需要继续工作时，另开会话，不带入相关附件或引用。不要反复发送、手工清除 `session_purge`、禁用触发器或用归档替代删除。

## 离线修复登录凭据

退出共用这个目录的桌面、CLI 和后台服务。用原系统账户运行 `zcode credentials inspect`，核对输出的路径。更改过服务数据目录时把 `ZCODE_DATA_BASE_DIR` 设为该目录（不是其下的 `.zcode/v2`）。命令不读取项目 `.env`，请提供原来的环境密钥或密钥文件。

使用桌面系统凭据库时，需从同一系统账户运行桌面包内的 Agent。以 Linux 正式版为例，下面的命令只检查，不改动凭据。其他操作替换最后的 `inspect`。离线命令不启动会话，也不准备搜索工具或下载模型配置。

```sh
ELECTRON_RUN_AS_NODE=1 /opt/ZCode-CE/zcode-ce /opt/ZCode-CE/resources/glm/zcode.cjs credentials inspect
```

1. 优先解锁系统凭据库、找回原密钥或从备份恢复。密钥不匹配、无权限、来源异常和不支持的加密格式都会阻止写入。无头包不能代替桌面系统凭据库。
2. `zcode credentials recover` 显示保留和移除数量。输入 `RECOVER` 移除不可读项；容器无法解析或原密钥确实丢失时，只有输入 `RESET` 才会重建容器或移除失钥项。它不能解密丢失的数据。其他输入取消。
3. 无法辨认原账号且确实要移除其残留连接时，单独运行 `zcode credentials clear-accounts`。输入 `CLEAR ACCOUNTS` 会清除**所有账号连接身份、认证来源、项目定位缓存与账号关联的 API 密钥**，包括仍能使用的连接。不清除 OAuth 登录，也不撤销服务端密钥。

写入前会在凭据文件旁生成私有 `credentials.json.recovery-*` 备份目录，包含原件和已有的 `credential-source`，不含主密钥。请勿上传。需要撤销时，先停写并另存当前文件，再按原路径恢复备份及配套密钥；不要回写旧代次文件。重启后为受影响的连接重新登录或配置密钥。

## 备份

### 推荐做法

先停止桌面端、后台 Host、独立 CLI 和无头服务等写入方。默认布局可在 Linux / macOS 上整体复制到私有目录：

```bash
backup="$(mktemp -d "$HOME/zcode-backup.XXXXXXXX")" &&
  cp -a "$HOME/.zcode" "$backup/" &&
  printf '备份目录：%s\n' "$backup"
```

`cp -a` 保留权限。另行指定的数据根或会话库需要一并备份，包括相应的 WAL 文件；系统凭据库和外部密钥不包含在目录副本里。

**凭据副本本身不足以恢复登录**：token 用 32 字节随机主密钥加密，密钥存在系统凭据库（macOS Keychain /
Windows Credential Manager / Linux Secret Service）或同目录 `credential-secret`。所以：

- 只备份 `credentials.json` ⇒ **换机/重装后解不开**（系统凭据库里的密钥不随文件走），只能重新登录。
- 同目录 `credential-secret` 也要一起备份才能在新机器上恢复；它同样是秘密，按凭据对待。

**不要只备份 `tasks-index.sqlite` 单个文件**。它运行在 WAL 模式（见下），最新提交可能还在
`-wal` 里，单文件副本会丢失最近的会话列表变更。要么整体复制目录，要么用 SQLite 自身的一致性导出：

```bash
sqlite3 ~/.zcode/v2/tasks-index.sqlite "VACUUM INTO '/path/to/tasks-index.backup.sqlite'"
```

`VACUUM INTO` 产出的是**已整理的一致性快照**（不含 `-wal`），可在应用运行时执行，适合做定期备份。
本机实测：2.9 MB 库导出为 2.8 MB，表结构与行数完整。

### 恢复

1. 停止全部写入方，将现有目录移到安全位置，不混用两次备份的数据库文件。
2. 在隔离目录核对备份，按原路径恢复服务数据和会话库，保留目录权限。使用系统凭据库时，密钥与原凭据路径绑定。
3. 核对 `credentials.json` 和私有密钥文件的权限为 `600`，启动后验证会话内容与登录状态。

### 不要备份的内容

`checkpoints/` 与 `logs/` 通常占目录总体积的绝大部分（见上表的实测体积），且都是可重建的中间产物。
如果只关心配置与凭据，跳过这两个目录即可。

> 应用内置了「资源管理器」的存储视图，按类别列出占用并标注可清理性
> （`packages/services/src/storage/domain/storageCatalog.ts`）。`setting.json`、
> `credentials.json` 等被显式标记为受保护路径，不会被清理流程删除。

## `tasks-index.sqlite` 的 WAL 注意事项

任务索引库使用 **WAL（write-ahead log）** 模式，由
`packages/services/src/session/tasksDatabase/startup.ts` 在启动时设置：

```
PRAGMA journal_mode = WAL
PRAGMA synchronous = NORMAL
PRAGMA foreign_keys = ON
PRAGMA busy_timeout = 25ms（启动迁移期；各 Repo 另设更长超时）
```

三个实际影响：

**1. 会看到 `-wal` / `-shm` 伴随文件。** 应用运行时 `tasks-index.sqlite-wal` 可能达到与主库相当
的体积，这是正常的。复制这三个文件时**必须一起复制**，且要在应用退出后 —— 运行中复制会得到
撕裂的快照。正常关闭后 SQLite 会自动清理这两个文件。

**2. 多进程并发写入。** 桌面多窗口场景下，每个窗口的 Host 会打开同一个库。写事务与首次
schema 升级**短暂等待锁**而不是立刻报 `SQLITE_BUSY`。这意味着启动瞬间可能出现
`waiting_for_lock` 阶段，属预期行为，不是卡死。

**3. 不要把库放在网络盘或同步目录。** WAL 依赖共享内存（`-shm`）与文件锁，NFS/SMB、
网盘同步客户端、容器 bind mount 都可能破坏这些语义，导致锁失效或库损坏。同理，
`ZCODE_DATA_BASE_DIR` 也不要指向这类位置。

### 启动时提示任务索引损坏

**不要删除 `tasks-index.sqlite` 或它的伴随文件来强制重建。** 会话列表能从会话库补回一部分，不代表能恢复手动分组、置顶、归档设置、自动化和闲时任务。迁移前自动备份只包含会话库。

1. 复制诊断信息并退出所有共用目录的进程。按[备份](#备份)保存完整数据目录和会话库，不要原地修复。
2. 在隔离副本中核对实际路径和同批 WAL/SHM。使用 `sqlite3 -readonly /path/to/copy/tasks-index.sqlite "PRAGMA integrity_check"` 检查副本，不在原库运行。结果不是 `ok` 或检查无法完成时保留副本和诊断信息，联系维护者；不要上传数据库或凭据。
3. 有经验证的完整备份时按[恢复](#恢复)处理。若诊断中是 `schema_too_new` 或 `checksum_mismatch`，先核对产生数据的版本和备份；这些错误不等同于索引损坏，不要修改迁移记录。
