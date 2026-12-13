import type {
  IZCodeTaskService,
  ZCodeGroupedTaskViewStructure,
  ZCodeTaskListWorkspaceScope,
} from "@zcode/services";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { fetchWorkspaceTaskRows } from "@/lib/taskListMembershipSets.js";

interface GroupedTaskSnapshot {
  structure: ZCodeGroupedTaskViewStructure;
  taskIndexItems: ZCodeTaskMeta[];
}

/** 一份读取器只属于一个服务代理和一组打开的工作区。换代时连同进行中的读取一起作废。 */
export class GroupedTaskSnapshotReader {
  private current?: { key: string; promise: Promise<GroupedTaskSnapshot | undefined> };

  constructor(
    private readonly service: Pick<IZCodeTaskService, "listGroupedTaskViewStructure" | "listTasks">,
    private readonly scopes: ZCodeTaskListWorkspaceScope[],
  ) {}

  load(key: string): Promise<GroupedTaskSnapshot | undefined> {
    if (this.current?.key === key) return this.current.promise;
    const promise: Promise<GroupedTaskSnapshot | undefined> = Promise.all([
      this.service.listGroupedTaskViewStructure({ workspaceScopes: this.scopes }),
      fetchWorkspaceTaskRows({ service: this.service, scopes: this.scopes }),
    ]).then(
      ([structure, taskIndexItems]) =>
        this.current?.promise === promise ? { structure, taskIndexItems } : undefined,
      (error: unknown) => {
        if (this.current?.promise !== promise) return undefined;
        this.current = undefined;
        throw error;
      },
    );
    this.current = { key, promise };
    return promise;
  }

  invalidate(): void {
    this.current = undefined;
  }
}
