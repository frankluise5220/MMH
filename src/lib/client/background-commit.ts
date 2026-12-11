"use client";

import { dispatchBackgroundTaskProgress } from "@/lib/client/background-tasks";

export type BackgroundCommitStep = {
  /** 状态条上这一步在做什么（可省略，省略时只显示 n/total）。 */
  label?: string;
  run: () => Promise<{ ok: boolean; error?: string }>;
};

export type BackgroundCommitOptions = {
  /** 同一张单据重复保存要复用同一个 id，状态条才不会叠成两条。 */
  id: string;
  title: string;
  steps: BackgroundCommitStep[];
  /** 完成时状态条上的那行字（状态条会沿用上一步的 label，不传就会一直停在「保存中」）。 */
  successLabel?: string;
  /** 把服务端错误码翻成人话，用于状态条与失败回调；不传就直接显示原始码。 */
  describeError?: (errorCode: string | undefined) => string;
  /** 全部成功后执行：通常是列表 / 汇总的后台刷新，不阻塞任何交互。 */
  onSuccess?: () => void;
  /** 任一步失败：参数是服务端返回的错误码（可直接丢给 i18n 映射）。 */
  onFailure?: (errorCode: string | undefined) => void;
};

/**
 * 「窗口已经关了，活还在后台干」的最小设施。
 *
 * 编辑窗点保存的第一原则是**马上消失**：用户改的是自己的数据，没必要盯着转圈。
 * 校验与写库放到这里顺序执行，进度 / 结果交给全局 `BackgroundTaskStatusBar`
 * （顶部一条，失败留 9 秒），调用方只需要决定成功后怎么刷新界面。
 *
 * 注意：调用方要保证第一个 step 之前已经做过本地校验 —— 关窗之后再用弹窗说
 * 「金额不能为空」是来不及的。
 */
export function runBackgroundCommit({
  id,
  title,
  steps,
  successLabel,
  describeError,
  onSuccess,
  onFailure,
}: BackgroundCommitOptions) {
  void (async () => {
    const total = steps.length;
    const describe = (code: string | undefined) => describeError?.(code) ?? code ?? "";
    dispatchBackgroundTaskProgress({ id, title, status: "running", current: 0, total });
    try {
      for (const [index, step] of steps.entries()) {
        dispatchBackgroundTaskProgress({
          id,
          title,
          status: "running",
          current: index,
          total,
          currentLabel: step.label,
        });
        const result = await step.run();
        if (!result.ok) {
          const message = describe(result.error);
          dispatchBackgroundTaskProgress({
            id,
            title,
            status: "error",
            current: index,
            total,
            currentLabel: message,
            messages: message ? [message] : [],
          });
          onFailure?.(result.error);
          return;
        }
      }
      dispatchBackgroundTaskProgress({
        id,
        title,
        status: "done",
        current: total,
        total,
        currentLabel: successLabel,
      });
      onSuccess?.();
    } catch (error) {
      // server action 被拦下（会话过期、只读账号、请求超时）时是抛错而不是 ok:false。
      console.error("[background-commit] 保存失败", error);
      const message = describe(error instanceof Error ? error.message : "");
      dispatchBackgroundTaskProgress({
        id,
        title,
        status: "error",
        current: 0,
        total,
        currentLabel: message,
        messages: message ? [message] : [],
      });
      onFailure?.(error instanceof Error ? error.message : undefined);
    }
  })();
}
