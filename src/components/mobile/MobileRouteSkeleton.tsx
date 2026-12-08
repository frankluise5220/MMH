/**
 * 移动端专用的路由级骨架屏。
 *
 * 为什么不用桌面那套：`(sidebar)/loading.tsx` 与 `investments/loading.tsx` 画的是
 * 「宽表头 + 表格行」，而手机上这三个主入口（概览 / 账户 / 投资）实际是
 * 「顶部汇总卡 + 白底卡片列表」。骨架与真实布局差太远时，骨架消失的瞬间整页会跳一下，
 * 反而比没有骨架更难受（2026-12-07 用户报移动端切换等待体感差）。
 *
 * 这里按真实布局的圆角 / 间距 / 卡片数画，三套 variant 对应三个主入口；
 * 高度用固定值而不是百分比，避免骨架自身再触发一次重排。
 *
 * 纯展示、无交互、无 hook —— 服务端组件与客户端组件都能直接用。
 */

type Variant = "overview" | "accounts" | "investments" | "fundDetail";

/** 顶部汇总卡：概览是深色渐变，账户/投资是纯 indigo，卡片高度不同。 */
function HeroSkeleton({ variant }: { variant: Variant }) {
  if (variant === "overview") {
    return (
      <section className="overflow-hidden rounded-[1.6rem] bg-gradient-to-br from-slate-950 via-indigo-950 to-indigo-700 shadow-[0_18px_44px_rgba(30,41,59,0.24)]">
        <div className="px-4 pb-4 pt-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="h-3 w-16 rounded bg-white/20" />
              <div className="mt-2 h-8 w-40 rounded bg-white/25" />
            </div>
            <div className="h-10 w-10 shrink-0 rounded-xl bg-white/12" />
          </div>
          <div className="mt-4 grid grid-cols-2 gap-2">
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="rounded-2xl bg-white/[0.08] px-3 py-2">
                <div className="h-2.5 w-12 rounded bg-white/20" />
                <div className="mt-2 h-4 w-20 rounded bg-white/25" />
              </div>
            ))}
          </div>
        </div>
        <div className="grid grid-cols-3 border-t border-white/10 bg-white/[0.06] px-1 py-2">
          {Array.from({ length: 3 }).map((_, index) => (
            <div key={index} className="px-2 py-1">
              <div className="h-2.5 w-10 rounded bg-white/20" />
              <div className="mt-2 h-4 w-16 rounded bg-white/25" />
            </div>
          ))}
        </div>
      </section>
    );
  }

  // 账户 / 投资：单块 indigo 汇总卡。
  return (
    <section className="rounded-lg bg-indigo-600 px-4 py-4 text-white shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="h-3 w-20 rounded bg-white/25" />
          <div className="mt-2 h-7 w-36 rounded bg-white/30" />
        </div>
        <div className="h-8 w-8 shrink-0 rounded-lg bg-white/20" />
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3 border-t border-white/15 pt-3">
        {Array.from({ length: 2 }).map((_, index) => (
          <div key={index}>
            <div className="h-2.5 w-12 rounded bg-white/25" />
            <div className="mt-1.5 h-4 w-20 rounded bg-white/30" />
          </div>
        ))}
      </div>
    </section>
  );
}

/** 一张白底卡片：左侧图标 + 标题/副标题，右侧金额/收益两行。 */
function CardSkeleton({ rows = 1, withIcon = true }: { rows?: number; withIcon?: boolean }) {
  return (
    <section className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
      {Array.from({ length: rows }).map((_, index) => (
        <div
          key={index}
          className={`flex min-h-16 items-center gap-3 px-3 py-2.5 ${index > 0 ? "border-t border-slate-100" : ""}`}
        >
          {withIcon ? <div className="h-9 w-9 shrink-0 rounded-lg bg-slate-100" /> : null}
          <div className="min-w-0 flex-1">
            <div className="h-3.5 w-28 rounded bg-slate-200" />
            <div className="mt-2 h-2.5 w-20 rounded bg-slate-100" />
          </div>
          <div className="shrink-0 text-right">
            <div className="ml-auto h-3.5 w-16 rounded bg-slate-200" />
            <div className="ml-auto mt-2 h-2.5 w-12 rounded bg-slate-100" />
          </div>
        </div>
      ))}
    </section>
  );
}

/** 分组标题 + 卡片：账户/投资页都是「分组头 + 组内卡片」的结构。 */
function GroupSkeleton({ rows }: { rows: number }) {
  return (
    <div className="space-y-1.5">
      <div className="h-3 w-24 rounded bg-slate-200" />
      <CardSkeleton rows={rows} />
    </div>
  );
}

export function MobileRouteSkeleton({ variant }: { variant: Variant }) {
  if (variant === "fundDetail") {
    // 基金详情：吸顶栏 + 收益大数字卡 + 曲线卡 + 持仓卡 + 收起的明细条。
    return (
      <div className="h-full overflow-y-auto bg-slate-100 pb-6">
        <header className="flex items-center gap-2 border-b border-slate-200 bg-white px-2 py-2">
          <div className="h-9 w-9 shrink-0 rounded-lg bg-slate-100" />
          <div className="min-w-0 flex-1">
            <div className="h-3.5 w-32 rounded bg-slate-200" />
            <div className="mt-2 h-2.5 w-24 rounded bg-slate-100" />
          </div>
        </header>
        <div className="space-y-2.5 px-3 pt-2.5">
          <section className="rounded-lg bg-white p-4 shadow-sm">
            <div className="h-3 w-16 rounded bg-slate-100" />
            <div className="mt-2 flex items-baseline gap-2">
              <div className="h-7 w-32 rounded bg-slate-200" />
              <div className="h-4 w-14 rounded bg-slate-100" />
            </div>
            <div className="mt-4 grid grid-cols-3 gap-3 border-t border-slate-100 pt-3">
              {Array.from({ length: 3 }).map((_, index) => (
                <div key={index}>
                  <div className="h-2.5 w-10 rounded bg-slate-100" />
                  <div className="mt-1.5 h-3.5 w-16 rounded bg-slate-200" />
                </div>
              ))}
            </div>
          </section>
          <section className="rounded-lg bg-white p-3 shadow-sm">
            <div className="flex items-center justify-between gap-2">
              <div className="h-3.5 w-20 rounded bg-slate-200" />
              <div className="h-3 w-12 rounded bg-slate-100" />
            </div>
            <div className="mt-2 flex gap-1 rounded-lg bg-slate-100 p-0.5">
              {Array.from({ length: 5 }).map((_, index) => (
                <div key={index} className="h-7 flex-1 rounded-md bg-white/70" />
              ))}
            </div>
            {/* 曲线区占位高度与真实图表一致（h-52），图表到位时不跳动 */}
            <div className="mt-3 h-52 w-full rounded-lg bg-slate-50" />
          </section>
          <section className="rounded-lg bg-white p-3 shadow-sm">
            <div className="h-3.5 w-20 rounded bg-slate-200" />
            <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
              {Array.from({ length: 4 }).map((_, index) => (
                <div key={index}>
                  <div className="h-2.5 w-12 rounded bg-slate-100" />
                  <div className="mt-1.5 h-3.5 w-20 rounded bg-slate-200" />
                </div>
              ))}
            </div>
          </section>
          <section className="overflow-hidden rounded-lg bg-white shadow-sm">
            <div className="flex items-center justify-between gap-2 px-3 py-3">
              <div className="h-3.5 w-24 rounded bg-slate-200" />
              <div className="h-3 w-12 rounded bg-slate-100" />
            </div>
          </section>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto bg-slate-100">
      <div className="space-y-2.5 px-3 pb-4 pt-2">
        <HeroSkeleton variant={variant} />

        {variant === "overview" ? (
          <>
            {/* 近 12 个月收支图：占位高度与 dynamic 加载占位一致（180） */}
            <section className="rounded-2xl bg-white shadow-sm ring-1 ring-slate-200">
              <div className="flex items-center gap-2 px-3 pb-1 pt-3">
                <div className="h-4 w-4 rounded bg-slate-200" />
                <div className="h-3.5 w-28 rounded bg-slate-200" />
              </div>
              <div className="px-2 pb-2">
                <div className="h-[180px] w-full rounded bg-slate-50" />
              </div>
            </section>
            {/* 资产/负债两栏卡 */}
            <section className="grid grid-cols-2 gap-2">
              {Array.from({ length: 2 }).map((_, index) => (
                <div key={index} className="rounded-2xl bg-white p-3 shadow-sm ring-1 ring-slate-200">
                  <div className="h-3 w-16 rounded bg-slate-200" />
                  <div className="mt-3 grid grid-cols-2 gap-2 border-t border-slate-100 pt-3">
                    <div className="h-3 w-full rounded bg-slate-100" />
                    <div className="h-3 w-full rounded bg-slate-100" />
                  </div>
                </div>
              ))}
            </section>
            <GroupSkeleton rows={3} />
            <GroupSkeleton rows={2} />
          </>
        ) : (
          <>
            <GroupSkeleton rows={3} />
            <GroupSkeleton rows={2} />
            <GroupSkeleton rows={4} />
          </>
        )}
      </div>
    </div>
  );
}
