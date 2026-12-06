import "@/lib/net/prefer-ipv4";
// Non-default (en-US / ja-JP) message catalogs are registered once per server
// process, before any request is served. Background tasks also render copy
// (installment notes, deposit interest) and must not fall back to Chinese.
import "@/lib/server/i18n-catalogs";
import { runDueSystemTasks } from "@/lib/server/system-tasks";
import { runAutoBackupTick, runWindowsStartupAutoBackupIfStale } from "@/lib/server/auto-backup";
import { reportLedgerInventoryHeartbeat } from "@/lib/server/ledger-inventory";

/**
 * System-level scheduled task runner.
 *
 * Runs at server start and then on an interval (MMH_SYSTEM_TASK_INTERVAL_MS,
 * default 10 minutes). The interval is unref()'d so it never keeps the server
 * process alive on shutdown, and a module-level flag prevents overlapping runs.
 * Set MMH_SYSTEM_TASKS_DISABLED=1 to turn this off (e.g. during maintenance).
 *
 * The ledger inventory heartbeat rides on the same tick but behind its own flag
 * so a failure there cannot stop due installments or backups.
 */
const SYSTEM_TASK_INTERVAL_MS = Math.max(
  60_000,
  Number(process.env.MMH_SYSTEM_TASK_INTERVAL_MS ?? 10 * 60 * 1000) || 10 * 60 * 1000,
);

let systemTaskRunning = false;
let systemTaskInterval: ReturnType<typeof setInterval> | null = null;

async function runSystemTaskTick() {
  if (systemTaskRunning) return;
  systemTaskRunning = true;
  try {
    await runDueSystemTasks();
  } catch (error) {
    console.error("[system-task] tick failed:", error);
  } finally {
    systemTaskRunning = false;
  }
}

// Automatic backup runs on the same tick but independently: a failure there
// must never prevent due installments (or vice versa) from being processed.
let autoBackupRunning = false;
let windowsStartupAutoBackupChecked = false;

async function runAutoBackupTickGuarded(options: { checkWindowsStartup?: boolean } = {}) {
  if (autoBackupRunning) return;
  autoBackupRunning = true;
  try {
    if (options.checkWindowsStartup && !windowsStartupAutoBackupChecked) {
      windowsStartupAutoBackupChecked = true;
      await runWindowsStartupAutoBackupIfStale();
    }
    await runAutoBackupTick();
  } catch (error) {
    console.error("[auto-backup] tick failed:", error);
  } finally {
    autoBackupRunning = false;
  }
}

// Ledger inventory heartbeat: refreshes the central registration service's view
// of this deployment's ledgers and members at most once every 6 hours
// (see ledger-inventory.ts). Independent flag, same reasoning as auto backup.
let inventoryReportRunning = false;

async function runInventoryReportTick() {
  if (inventoryReportRunning) return;
  inventoryReportRunning = true;
  try {
    await reportLedgerInventoryHeartbeat();
  } catch (error) {
    console.error("[ledger-inventory] tick failed:", error);
  } finally {
    inventoryReportRunning = false;
  }
}

function registerNodeRuntime() {
  if (systemTaskInterval) return;
  if (String(process.env.MMH_SYSTEM_TASKS_DISABLED ?? "") === "1") return;

  const firstRun = setTimeout(() => {
    void runSystemTaskTick();
    void runAutoBackupTickGuarded({ checkWindowsStartup: true });
    void runInventoryReportTick();
  }, 30_000);
  firstRun.unref?.();

  systemTaskInterval = setInterval(() => {
    void runSystemTaskTick();
    void runAutoBackupTickGuarded();
    void runInventoryReportTick();
  }, SYSTEM_TASK_INTERVAL_MS);
  systemTaskInterval.unref?.();
}

registerNodeRuntime();
