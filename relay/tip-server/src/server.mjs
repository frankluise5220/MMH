import { openDatabase } from "./db.mjs";
import { createTipServer } from "./http.mjs";

const port = Number(process.env.TIP_PORT ?? 6191);
const host = process.env.TIP_HOST ?? "127.0.0.1";
const dbPath = process.env.TIP_DB_PATH ?? "./data/tips.db";
const adminToken = process.env.TIP_ADMIN_TOKEN ?? "";

if (!adminToken || adminToken.length < 16) {
  console.error("TIP_ADMIN_TOKEN must be set to a random string of at least 16 characters.");
  process.exit(1);
}

const db = openDatabase(dbPath);

const afdian = {
  userId: process.env.AFDIAN_USER_ID?.trim() || null,
  token: process.env.AFDIAN_API_TOKEN?.trim() || null,
  apiBase: process.env.AFDIAN_API_BASE?.trim() || "https://afdian.com",
  webhookPublicKey: process.env.AFDIAN_WEBHOOK_PUBLIC_KEY || undefined,
  allowUnsigned: process.env.AFDIAN_ALLOW_UNSIGNED_WEBHOOK === "1",
};

const afdianReady = Boolean(afdian.userId);
if (afdianReady && !afdian.token) {
  console.warn(
    "[tip-server] AFDIAN_USER_ID is set without AFDIAN_API_TOKEN: unsigned webhooks will be rejected and order sync stays disabled.",
  );
}
console.log(`[tip-server] afdian channel: ${afdianReady ? "enabled" : "disabled"}`);

const server = createTipServer({ db, adminToken, afdian });

server.listen(port, host, () => {
  console.log(`[tip-server] listening on http://${host}:${port} (db: ${dbPath})`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => {
      try {
        db.close();
      } catch {
        // ignore
      }
      process.exit(0);
    });
  });
}
