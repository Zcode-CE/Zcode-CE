// Modified by ZCode: 只派生影响会话布局的组尾标记，不聚合分享数据。
import type { HighspeedMessageMeta } from "@zcode/shared";

export interface HighspeedOutputFooterMark {
  /** 已到期且有输出的卡片组尾，沿用助手回合的布局容器。 */
  showHighspeedOutputFooter?: true;
}

interface HighspeedFooterUnit {
  visibleUserInputs: readonly { highspeed?: HighspeedMessageMeta }[];
  assistantWorkRows: readonly { kind: string }[];
}

/** 同卡最后一轮可能因中断没有正文；只有整张卡都没有输出时才忽略它。 */
export function markHighspeedOutputFooterUnits<T extends HighspeedFooterUnit>(
  units: T[],
  nowMs: number,
): (T & HighspeedOutputFooterMark)[] {
  let cards: Map<string, { lastIndex: number; hasOutput: boolean; expired: boolean }> | undefined;
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index]!;
    for (const { highspeed } of unit.visibleUserInputs) {
      if (!highspeed) continue;
      cards ??= new Map();
      const { cardId, outputTokens, expiresAt } = highspeed;
      const card = cards.get(cardId);
      cards.set(cardId, {
        lastIndex: index,
        hasOutput:
          card?.hasOutput ||
          (outputTokens ?? 0) > 0 ||
          unit.assistantWorkRows.some((row) => row.kind !== "timelineMarker"),
        // 同轮可能存在多条输入，过期判定只看卡片最后出现的那一轮。
        expired: expiresAt <= nowMs || (card?.lastIndex === index && card.expired),
      });
    }
  }
  if (!cards) return units;

  let marked: (T & HighspeedOutputFooterMark)[] | undefined;
  for (const { lastIndex, hasOutput, expired } of cards.values()) {
    if (!hasOutput || !expired) continue;
    marked ??= units.slice();
    marked[lastIndex] = { ...units[lastIndex]!, showHighspeedOutputFooter: true };
  }
  return marked ?? units;
}
