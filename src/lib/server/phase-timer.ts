/**
 * 轻量阶段计时器：用于给「一个请求里串行做完很多事」的接口打耗时日志。
 *
 * 用法：
 *   const timer = createPhaseTimer();
 *   ...            timer.mark("setup");
 *   ...            timer.mark("navFetch");
 *   logger.info(`[batch-execute] ${timer.summary()}`, "batch-execute");
 *
 * summary() 形如 `setup 12ms navFetch 4568ms commit 703ms total 5300ms`，
 * 每个 mark 记的是「距上一个 mark」的耗时，total 是距创建的耗时。
 */
export type PhaseTimer = {
  /** 记一个阶段，返回距创建时刻的总耗时（ms）。 */
  mark: (name: string) => number;
  /** 距创建时刻的总耗时（ms）。 */
  elapsed: () => number;
  /** 只返回各阶段明细，不含 total。 */
  detail: () => string;
  /** 各阶段明细 + total。 */
  summary: () => string;
};

export function createPhaseTimer(): PhaseTimer {
  const start = Date.now();
  let last = start;
  const parts: string[] = [];

  const elapsed = () => Date.now() - start;
  const detail = () => parts.join(" ");

  return {
    mark(name: string) {
      const now = Date.now();
      parts.push(`${name} ${now - last}ms`);
      last = now;
      return now - start;
    },
    elapsed,
    detail,
    summary() {
      const body = parts.length > 0 ? `${detail()} ` : "";
      return `${body}total ${elapsed()}ms`;
    },
  };
}
