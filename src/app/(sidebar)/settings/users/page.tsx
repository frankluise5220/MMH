"use client";
import { ModalLayer } from "@/components/ModalLayer";

import { useState, useEffect } from "react";
import { AlertTriangle, UserRoundCheck, UserRoundPlus, X } from "lucide-react";
import {
  SettingsActionButton,
  SettingsEmptyRow,
  SettingsPageHeader,
  SettingsPrimaryAddButton,
  SettingsRowActions,
  SettingsSection,
  SettingsTable,
  SettingsTd,
  SettingsTh,
} from "@/components/settings/SettingsPageScaffold";
import { usersMissingAccountRecovery } from "@/lib/account-recovery";
import { SESSION_DAY_OPTIONS } from "@/lib/session-days";
import { useI18n } from "@/lib/i18n";
import { CredentialPasswordField, resetCredentialKindCache } from "@/components/CredentialPasswordField";
import { notifySettingsDataChanged } from "@/lib/client/settingsCache";
import { FolderTabs } from "@/app/login/FolderTabs";

type ManagedUser = {
  id: string;
  name: string;
  email?: string | null;
  role: string;
  isSystem?: boolean;
  hasPassword?: boolean;
  sessionDays?: number;
  registrationPrincipalId?: string | null;
  /**
   * MMH membership address captured when the binding was made. Falls back to
   * `email` for bindings created before this column existed, until the account
   * signs in with MMH once and backfills it.
   */
  registrationEmail?: string | null;
  fnosUid?: string | null;
  createdAt?: string;
};

/**
 * 「添加用户 → MMH 用户」页签。
 *
 * 从零创建一个纯 MMH 用户（无本地密码）。两种子模式：
 *  - existing：验证已有 MMH 身份（邮箱 + 会员密码）→ add-mmah/bind-existing；
 *  - email：邮箱验证码注册新 MMH 身份 → add-mmah/send-code + confirm。
 * 成功后回调 onAdded（父组件刷新用户列表并关闭弹窗）。
 */
function AddMmhPanel({ onAdded, onError }: { onAdded: () => void; onError: (msg: string) => void }) {
  const { t } = useI18n();
  const [method, setMethod] = useState<"existing" | "email">("existing");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [role, setRole] = useState("user");
  const [codeSent, setCodeSent] = useState(false);
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [forgotMode, setForgotMode] = useState(false);

  function resetError() {
    onError("");
  }

  function validateEmail(): string | null {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return t("settings.users.register.error.emailInvalid");
    return null;
  }

  function switchMethod(next: "existing" | "email") {
    setMethod(next);
    resetError();
    setForgotMode(false);
    setCodeSent(false);
    setCode("");
    setPassword("");
    setConfirmPassword("");
  }

  /** 发「注册」验证码（添加 MMH 用户 → 注册新身份）。 */
  async function sendRegisterCode() {
    const err = validateEmail();
    if (err) { onError(err); return; }
    setSending(true);
    resetError();
    try {
      const res = await fetch("/api/v1/settings/users/add-mmah/send-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      const data = await res.json().catch(() => null);
      if (data?.ok) {
        setCodeSent(true);
      } else {
        onError(data?.code === "DUPLICATE_EMAIL"
          ? t("settings.users.register.error.emailTaken")
          : data?.error || t("settings.users.register.error.sendFailed"));
      }
    } catch {
      onError(t("settings.users.register.error.network"));
    } finally {
      setSending(false);
    }
  }

  /** 发「找回密码」验证码（已有 MMH 账号 → 忘记密码）。 */
  async function sendResetCode() {
    const err = validateEmail();
    if (err) { onError(err); return; }
    setSending(true);
    resetError();
    try {
      const res = await fetch("/api/v1/auth/mmh-password-reset/send-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      const data = await res.json().catch(() => null);
      if (data?.ok) {
        setCodeSent(true);
      } else {
        onError(data?.error || t("settings.users.register.error.sendFailed"));
      }
    } catch {
      onError(t("settings.users.register.error.network"));
    } finally {
      setSending(false);
    }
  }

  /** 绑定已有 MMH 账号（邮箱 + 会员密码），创建新 User。 */
  async function bindExisting() {
    const emailError = validateEmail();
    if (emailError) { onError(emailError); return; }
    if (!password.trim()) { onError(t("settings.users.error.passwordRequired")); return; }
    setSubmitting(true);
    resetError();
    try {
      const res = await fetch("/api/v1/settings/users/add-mmah/bind-existing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), password: password.trim(), role }),
      });
      const data = await res.json().catch(() => null);
      if (data?.ok) {
        onAdded();
      } else {
        onError(data?.error || t("settings.users.register.error.failed"));
      }
    } catch (error) {
      onError(error instanceof Error && error.message ? error.message : t("settings.users.register.error.network"));
    } finally {
      setSubmitting(false);
    }
  }

  /** 忘记密码：重置 MMH 会员密码后，用新密码直接绑定（创建新 User）。 */
  async function resetAndBind() {
    if (!code.trim()) { onError(t("settings.users.register.error.invalidCode")); return; }
    if (password.trim().length < 8) { onError(t("login.mmhReset.error.passwordTooShort")); return; }
    if (password.trim() !== confirmPassword.trim()) { onError(t("login.error.passwordMismatch")); return; }
    setSubmitting(true);
    resetError();
    try {
      const resetRes = await fetch("/api/v1/auth/mmh-password-reset/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), code: code.trim(), newPassword: password.trim() }),
      });
      const resetData = await resetRes.json().catch(() => null);
      if (!resetData?.ok) {
        onError(resetData?.code === "INVALID_OR_EXPIRED_CODE"
          ? t("settings.users.register.error.invalidCode")
          : resetData?.error || t("login.mmhReset.error.failed"));
        return;
      }
      const bindRes = await fetch("/api/v1/settings/users/add-mmah/bind-existing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), password: password.trim(), role }),
      });
      const bindData = await bindRes.json().catch(() => null);
      if (bindData?.ok) {
        onAdded();
      } else {
        onError(bindData?.error || t("settings.users.register.error.failed"));
      }
    } catch (error) {
      onError(error instanceof Error && error.message ? error.message : t("settings.users.register.error.network"));
    } finally {
      setSubmitting(false);
    }
  }

  /** 注册新 MMH 账号：验证码 + 会员密码，注册后直接创建并绑定。 */
  async function registerAndBind() {
    if (!code.trim()) { onError(t("settings.users.register.error.invalidCode")); return; }
    if (password.trim().length < 8) { onError(t("login.mmhReset.error.passwordTooShort")); return; }
    if (password.trim() !== confirmPassword.trim()) { onError(t("login.error.passwordMismatch")); return; }
    setSubmitting(true);
    resetError();
    try {
      const res = await fetch("/api/v1/settings/users/add-mmah/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: email.trim(),
          code: code.trim(),
          role,
          mmhPassword: password.trim(),
        }),
      });
      const data = await res.json().catch(() => null);
      if (data?.ok) {
        onAdded();
      } else {
        onError(data?.code === "INVALID_OR_EXPIRED_CODE"
          ? t("settings.users.register.error.invalidCode")
          : data?.error || t("settings.users.register.error.failed"));
      }
    } catch (error) {
      onError(error instanceof Error && error.message ? error.message : t("settings.users.register.error.network"));
    } finally {
      setSubmitting(false);
    }
  }

  const emailField = (
    <div>
      <input
        type="email"
        className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
        value={email}
        onChange={(e) => { setEmail(e.target.value); resetError(); }}
        placeholder={t("settings.users.register.placeholder.mmhAccount")}
        autoFocus
      />
    </div>
  );

  const codeAndPasswordFields = (
    <>
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1.5">{t("settings.users.register.field.code")}</label>
        <input
          type="text"
          inputMode="numeric"
          maxLength={6}
          className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none tracking-widest"
          value={code}
          onChange={(e) => { setCode(e.target.value.replace(/\D/g, "")); resetError(); }}
          placeholder={t("settings.users.register.placeholder.code")}
        />
      </div>
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1.5">{t("settings.users.register.field.mmhMemberPassword")}</label>
        <input
          type="password"
          className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
          value={password}
          onChange={(e) => { setPassword(e.target.value); resetError(); }}
          placeholder={t("settings.users.register.placeholder.mmhMemberPassword")}
        />
      </div>
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1.5">{t("settings.users.register.field.confirmMmhMemberPassword")}</label>
        <input
          type="password"
          className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
          value={confirmPassword}
          onChange={(e) => { setConfirmPassword(e.target.value); resetError(); }}
          placeholder={t("settings.users.register.placeholder.mmhMemberPassword")}
        />
      </div>
    </>
  );

  return (
    <div className="space-y-4">
      <FolderTabs
        tabs={[
          { id: "existing", label: t("settings.users.register.methodExisting") },
          { id: "email", label: t("settings.users.register.methodEmail") },
        ]}
        activeId={method}
        onChange={(id) => switchMethod(id as "existing" | "email")}
        variant="stretch"
        panelClassName="space-y-4 h-[23rem] overflow-y-auto"
      >
        {method === "existing" ? (
          forgotMode ? (
            codeSent ? (
              <>
                {emailField}
                {codeAndPasswordFields}
                <div className="flex justify-end gap-2">
                  <button type="button" className="secondary-button h-9 px-4" onClick={() => switchMethod("existing")}>{t("common.cancel")}</button>
                  <button type="button" className="primary-button h-9 px-4 disabled:opacity-50"
                    onClick={resetAndBind} disabled={submitting || code.trim().length < 6 || password.trim().length < 8 || confirmPassword.trim().length < 8}>
                    {submitting ? t("settings.users.register.submitting") : t("settings.users.register.confirmResetBind")}
                  </button>
                </div>
              </>
            ) : (
              <>
                {emailField}
                <div className="flex justify-end gap-2">
                  <button type="button" className="secondary-button h-9 px-4" onClick={() => { setForgotMode(false); resetError(); }}>{t("common.cancel")}</button>
                  <button type="button" className="primary-button h-9 px-4 disabled:opacity-50"
                    onClick={sendResetCode} disabled={sending || !email.trim()}>
                    {sending ? t("settings.users.register.submitting") : t("settings.users.register.sendCode")}
                  </button>
                </div>
              </>
            )
          ) : (
            <>
              {emailField}
              <div>
                <input
                  type="password"
                  className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
                  value={password}
                  onChange={(e) => { setPassword(e.target.value); resetError(); }}
                  placeholder={t("settings.users.register.placeholder.mmhPassword")}
                />
              </div>
              <div className="text-[11px] text-slate-500">{t("settings.users.addMmh.hintExisting")}</div>
              <button
                type="button"
                className="w-full text-xs text-slate-500 hover:text-slate-700"
                onClick={() => { setForgotMode(true); resetError(); setCodeSent(false); }}
              >
                {t("login.forgotPassword")}
              </button>
            </>
          )
        ) : (
          codeSent ? (
            <>
              {emailField}
              {codeAndPasswordFields}
              <div className="flex justify-end gap-2">
                <button type="button" className="secondary-button h-9 px-4" onClick={() => switchMethod("email")}>{t("common.cancel")}</button>
                <button type="button" className="primary-button h-9 px-4 disabled:opacity-50"
                  onClick={registerAndBind} disabled={submitting || code.trim().length < 6 || password.trim().length < 8 || confirmPassword.trim().length < 8}>
                  {submitting ? t("settings.users.register.submitting") : t("settings.users.register.confirmRegisterBind")}
                </button>
              </div>
            </>
          ) : (
            <>
              {emailField}
              <div className="flex justify-end gap-2">
                <button type="button" className="secondary-button h-9 px-4" onClick={() => switchMethod("existing")}>{t("common.cancel")}</button>
                <button type="button" className="primary-button h-9 px-4 disabled:opacity-50"
                  onClick={sendRegisterCode} disabled={sending || !email.trim()}>
                  {sending ? t("settings.users.register.submitting") : t("settings.users.register.sendCode")}
                </button>
              </div>
            </>
          )
        )}
      </FolderTabs>

      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1.5">{t("settings.users.field.role")}</label>
        <select className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
          value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="admin">{t("settings.users.roleOptionAdmin")}</option>
          <option value="user">{t("settings.users.roleOptionUser")}</option>
          <option value="viewer">{t("settings.users.roleOptionViewer")}</option>
        </select>
      </div>

      <div className="flex justify-end gap-2">
        {method === "existing" && !forgotMode ? (
          <button type="button" className="primary-button h-9 px-4 disabled:opacity-50"
            onClick={bindExisting} disabled={submitting || !email.trim() || !password.trim()}>
            {submitting ? t("settings.users.register.submitting") : t("settings.users.register.bindMmh")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function UserModal({
  initial,
  onSave,
  onCancel,
  onMmhAdded,
  users,
  mmhEnabled,
}: {
  initial?: ManagedUser;
  onSave: (data: { name: string; email?: string; role: string; password?: string }) => void;
  onCancel: () => void;
  onMmhAdded?: () => void;
  users: ManagedUser[];
  /** False when this deployment has no MMH registration service: the MMH tab is
   * a dead end then, so it is not offered at all. */
  mmhEnabled: boolean;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(initial?.name ?? "");
  const [email, setEmail] = useState(initial?.email ?? "");
  const [role, setRole] = useState(initial?.role ?? "user");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [addTab, setAddTab] = useState<"local" | "mmh">("local");
  const isSystemUser = initial?.isSystem ?? false;
  const hasExistingPassword = initial?.hasPassword ?? false;
  const isEditing = !!initial;

  // Whether this is the last admin of the current ledger and is being demoted.
  const isLastAdmin = initial?.role === "admin" && users.filter(u => u.role === "admin").length <= 1;

  function validate(): string | null {
    if (!name.trim()) return t("settings.users.error.usernameRequired");
    if (!isEditing) {
      if (!password && !confirmPassword) return t("settings.users.error.passwordRequired");
      if (password !== confirmPassword) return t("settings.users.error.passwordMismatch");
    } else {
      // When editing, both password fields must match if either was filled in.
      if (password || confirmPassword) {
        if (password !== confirmPassword) return t("settings.users.error.passwordMismatch");
      }
    }
    return null;
  }

  function handleSubmit() {
    const err = validate();
    if (err) { setError(err); return; }
    setError("");
    onSave({ name: name.trim(), email: email.trim() || undefined, role, password: password.trim() || undefined });
  }

  const localFields = (
    <div className="space-y-4">
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1.5">{t("settings.users.field.username")}</label>
        <input className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
          placeholder={t("settings.users.placeholder.username")} value={name} onChange={(e) => { setName(e.target.value); setError(""); }} autoFocus />
      </div>
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1.5">{t("settings.users.field.recoveryEmail")}</label>
        <input className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
          placeholder={t("settings.users.placeholder.recoveryEmail")} value={email ?? ""} onChange={(e) => { setEmail(e.target.value); setError(""); }} />
      </div>
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1.5">{t("settings.users.field.role")}</label>
        <select className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none disabled:opacity-60 disabled:bg-slate-50"
          value={role} onChange={(e) => setRole(e.target.value)} disabled={isSystemUser}>
          <option value="admin">{t("settings.users.roleOptionAdmin")}</option>
          <option value="user">{t("settings.users.roleOptionUser")}</option>
          <option value="viewer">{t("settings.users.roleOptionViewer")}</option>
        </select>
        {isSystemUser && <div className="mt-1 text-[11px] text-slate-500">{t("settings.users.systemRoleFixed")}</div>}
        {isLastAdmin && !isSystemUser && <div className="mt-1 text-[11px] text-amber-600">{t("settings.users.lastAdminWarning")}</div>}
      </div>
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1.5">
          {isEditing ? (hasExistingPassword ? t("settings.users.password.edit") : t("settings.users.password.set")) : t("settings.users.password.label")}
        </label>
        <div className="relative">
          <input
            type={showPassword ? "text" : "password"}
            className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 pr-10 text-sm outline-none"
            placeholder={isEditing ? (hasExistingPassword ? t("settings.users.placeholder.passwordKeep") : t("settings.users.placeholder.passwordNew")) : t("settings.users.password.set")}
            value={password} onChange={(e) => { setPassword(e.target.value); setError(""); }}
          />
          <button type="button"
            className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-slate-400 hover:text-slate-600 select-none"
            onClick={() => setShowPassword(!showPassword)}
            tabIndex={-1}
          >
            {showPassword ? t("settings.users.password.hide") : t("settings.users.password.show")}
          </button>
        </div>
      </div>
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1.5">
          {isEditing ? t("settings.users.confirmPassword.edit") : t("settings.users.confirmPassword.label")}
        </label>
        <input
          type={showPassword ? "text" : "password"}
          className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
          placeholder={t("settings.users.placeholder.confirmPassword")}
          value={confirmPassword} onChange={(e) => { setConfirmPassword(e.target.value); setError(""); }}
        />
      </div>
      <div className="flex justify-end gap-2">
        <button className="primary-button h-9 px-4 disabled:opacity-50"
          onClick={handleSubmit} disabled={!name.trim()}>
          {isEditing ? t("common.save") : t("settings.users.add")}
        </button>
      </div>
    </div>
  );

  return (
    <ModalLayer className="app-modal-backdrop">
      <div className="app-modal-panel modal-width-compact">
        <div className="modal-header shrink-0">
          <div className="text-sm font-semibold text-slate-800">{isEditing ? t("settings.users.modalTitleEdit") : t("settings.users.modalTitleAdd")}</div>
          <button type="button" onClick={onCancel} className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0" title={t("table.close")} aria-label={t("table.close")}>
            <X className="h-4 w-4 shrink-0" />
          </button>
        </div>
        {isEditing ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-5">
            {error && (
              <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-md px-3 py-2 mb-4">{error}</div>
            )}
            {localFields}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-5">
            {error && (
              <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-md px-3 py-2 mb-3">{error}</div>
            )}
            <FolderTabs
              tabs={[
                { id: "local", label: t("settings.users.tab.local") },
                ...(mmhEnabled ? [{ id: "mmh", label: t("settings.users.tab.mmh") }] : []),
              ]}
              activeId={addTab}
              onChange={(id) => { setAddTab(id as "local" | "mmh"); setError(""); }}
              variant="stretch"
              panelClassName="space-y-4"
            >
              {addTab === "local" || !mmhEnabled ? (
                localFields
              ) : (
                <AddMmhPanel
                  onAdded={() => onMmhAdded?.()}
                  onError={(msg) => setError(msg)}
                />
              )}
            </FolderTabs>
          </div>
        )}
      </div>
    </ModalLayer>
  );
}

/**
 * 「绑定飞牛用户」弹窗：把账簿用户绑定到飞牛统一网关的登录用户。
 *
 * 绑定值 = 飞牛用户名（X-Trim-Username，如 jsbyfubin），不是数字 UID，也不是
 * FN Connect / FN ID —— 后两者跟统一网关身份无关。打开时优先预填当前网关注入
 * 的飞牛用户名（管理员就是在用它访问本应用），已有绑定则预填已绑定的值。
 */
function FnosBindModal({
  target,
  currentGatewayUser,
  onClose,
  onBound,
}: {
  target: ManagedUser;
  /** 当前请求携带的飞牛用户名（不在网关后面时为 null）。 */
  currentGatewayUser: string | null;
  onClose: () => void;
  onBound: () => void;
}) {
  const { t } = useI18n();
  const [fnosUid, setFnosUid] = useState(target.fnosUid ?? currentGatewayUser ?? "");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  // 当前网关用户与输入框不一致时，给一个一键填入的入口 —— 绑定的绝大多数场景
  // 就是「把我自己（当前登录的飞牛用户）绑到这条账簿用户上」。
  const canUseCurrentGatewayUser = Boolean(currentGatewayUser) && fnosUid.trim() !== currentGatewayUser;

  async function submit(value: string | null) {
    setSubmitting(true);
    setError("");
    try {
      const res = await fetch("/api/v1/settings/users/bind-fnid", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: target.id, fnosUid: value }),
      });
      const data = await res.json().catch(() => null);
      if (data?.ok) {
        onBound();
        onClose();
      } else {
        setError(data?.code === "FNOS_UID_TAKEN"
          ? t("settings.users.register.error.fnosUidTaken")
          : data?.error || t("settings.users.register.error.fnidBindFailed"));
      }
    } catch {
      setError(t("settings.users.register.error.fnidBindFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalLayer className="app-modal-backdrop">
      <div className="app-modal-panel modal-width-compact">
        <div className="modal-header shrink-0">
          <div className="text-sm font-semibold text-slate-800">{t("settings.users.register.bindFnid")}</div>
          <button type="button" onClick={onClose} className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0" title={t("table.close")} aria-label={t("table.close")}><X className="h-4 w-4" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto space-y-4 p-5">
          {error && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600">{error}</div>}
          <div className="text-xs text-slate-600">{t("settings.users.register.hintFnid")}</div>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-600">{t("settings.users.register.field.fnid")}</label>
            <input
              autoFocus
              value={fnosUid}
              onChange={(event) => { setFnosUid(event.target.value); setError(""); }}
              placeholder={t("settings.users.register.placeholder.fnid")}
              className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
            />
          </div>
          {currentGatewayUser && (
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
              <span className="truncate">{t("settings.users.register.currentFnosUser", { user: currentGatewayUser })}</span>
              {canUseCurrentGatewayUser && (
                <button
                  type="button"
                  className="shrink-0 text-xs text-slate-500 underline-offset-2 hover:text-slate-700 hover:underline"
                  onClick={() => { setFnosUid(currentGatewayUser); setError(""); }}
                >
                  {t("settings.users.register.useCurrentFnosUser")}
                </button>
              )}
            </div>
          )}
          <div className="text-xs text-slate-500">{t("settings.users.register.fnidBound")}: {target.fnosUid || t("settings.users.status.local")}</div>
          <div className="flex justify-end gap-2">
            {target.fnosUid && <button type="button" className="secondary-button h-9 px-4" onClick={() => void submit(null)} disabled={submitting}>{t("common.delete")}</button>}
            <button type="button" className="primary-button h-9 px-4 disabled:opacity-50" onClick={() => void submit(fnosUid.trim())} disabled={submitting || !fnosUid.trim()}>
              {submitting ? t("settings.users.register.submitting") : t("common.save")}
            </button>
          </div>
        </div>
      </div>
    </ModalLayer>
  );
}

/**
 * 「绑定本地用户」弹窗：给尚无本地账户的用户（纯 MMH / 纯飞牛账户）新建一个
 * 本地登录身份（本地账户名 + 本地密码）。本地账户名默认取当前显示名（飞牛账户
 * 即飞牛用户名），可自行修改。复用 PUT /api/v1/settings/users 写 name + password。
 */
function PasswordSetModal({
  target,
  onClose,
  onSaved,
}: {
  target: ManagedUser;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  // 本地账户名独立于显示名：默认取当前 name（飞牛账户即飞牛显示名），可改。
  const [localName, setLocalName] = useState(target.name ?? "");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function submit() {
    if (!localName.trim()) {
      setError(t("settings.users.error.usernameRequired"));
      return;
    }
    if (password.length < 6) {
      setError(t("settings.users.error.passwordRequired"));
      return;
    }
    if (password !== confirmPassword) {
      setError(t("settings.users.error.passwordMismatch"));
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const res = await fetch("/api/v1/settings/users", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: target.id,
          name: localName.trim(),
          role: target.role,
          password: password.trim(),
        }),
      });
      const result = await res.json().catch(() => null);
      if (result?.ok) {
        resetCredentialKindCache();
        onSaved();
        onClose();
      } else {
        setError(
          result?.code === "DUPLICATE_USERNAME"
            ? t("settings.users.error.usernameTaken")
            : result?.error || t("settings.users.updateFailed"),
        );
      }
    } catch {
      setError(t("settings.users.updateFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalLayer className="app-modal-backdrop">
      <div className="app-modal-panel modal-width-compact">
        <div className="modal-header shrink-0">
          <div className="text-sm font-semibold text-slate-800">{t("settings.users.bindLocal")}</div>
          <button type="button" onClick={onClose} className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0" title={t("table.close")} aria-label={t("table.close")}><X className="h-4 w-4" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          <FolderTabs
            tabs={[{ id: "local", label: t("settings.users.tab.local") }]}
            activeId="local"
            onChange={() => {}}
            variant="stretch"
            panelClassName="space-y-4"
          >
            {error && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600">{error}</div>}
            <div className="text-xs text-slate-600">{t("settings.users.bindLocal.hint")}</div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-600">{t("settings.users.bindLocal.field.username")}</label>
              <input
                autoFocus
                value={localName}
                onChange={(e) => { setLocalName(e.target.value); setError(""); }}
                placeholder={t("settings.users.bindLocal.placeholder.username")}
                className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-600">{t("settings.users.bindLocal.field.password")}</label>
              <input
                type="password"
                value={password}
                onChange={(e) => { setPassword(e.target.value); setError(""); }}
                placeholder={t("settings.users.password.set")}
                className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-600">{t("settings.users.bindLocal.field.confirm")}</label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => { setConfirmPassword(e.target.value); setError(""); }}
                placeholder={t("settings.users.bindLocal.placeholder.confirm")}
                onKeyDown={(e) => { if (e.key === "Enter") void submit(); }}
                className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" className="primary-button h-9 px-4 disabled:opacity-50"
                onClick={submit} disabled={submitting || !localName.trim() || password.length < 6}>
                {submitting ? t("settings.users.register.submitting") : t("common.save")}
              </button>
            </div>
          </FolderTabs>
        </div>
      </div>
    </ModalLayer>
  );
}

function RegisterModal({
  target,
  onClose,
  onRegistered,
}: {
  target: ManagedUser;
  onClose: () => void;
  onRegistered: () => void;
}) {  const { t } = useI18n();
  const [method, setMethod] = useState<"existing" | "email">("existing");
  // Pre-fill with the bound MMH account, never with the local contact email: the
  // local field is an editable address, and offering it here is what used to
  // look like "this is the MMH account you are binding".
  const [email, setEmail] = useState(target.registrationEmail?.trim() ?? "");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [forgotMode, setForgotMode] = useState(false);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // Success is a flag, not a payload. The MMH principalId the service issues is
  // an internal correlation id — it cannot be used to sign in or recover
  // anything — so it is never surfaced here; the verified email is what the
  // user actually needs to see.
  const [done, setDone] = useState(false);

  function validateEmail(): string | null {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return t("settings.users.register.error.emailInvalid");
    return null;
  }

  function switchMethod(next: "existing" | "email") {
    setMethod(next);
    setError("");
    setForgotMode(false);
    setCodeSent(false);
    setCode("");
    setPassword("");
    setConfirmPassword("");
  }

  /** 发「找回密码」验证码（已有 MMH 账号 → 忘记密码）。 */
  async function sendResetCode() {
    const err = validateEmail();
    if (err) { setError(err); return; }
    setSending(true);
    setError("");
    try {
      const res = await fetch("/api/v1/auth/mmh-password-reset/send-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      const data = await res.json().catch(() => null);
      if (data?.ok) {
        setCodeSent(true);
      } else {
        setError(data?.error || t("settings.users.register.error.sendFailed"));
      }
    } catch {
      setError(t("settings.users.register.error.network"));
    } finally {
      setSending(false);
    }
  }

  /** 发「注册」验证码（注册 MMH 账号）。 */
  async function sendRegisterCode() {
    const err = validateEmail();
    if (err) { setError(err); return; }
    setSending(true);
    setError("");
    try {
      const res = await fetch("/api/v1/settings/users/register/send-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: target.id, email: email.trim() }),
      });
      const data = await res.json().catch(() => null);
      if (data?.ok) {
        setCodeSent(true);
      } else {
        setError(data?.error || t("settings.users.register.error.sendFailed"));
      }
    } catch {
      setError(t("settings.users.register.error.network"));
    } finally {
      setSending(false);
    }
  }

  /** 绑定已有 MMH 账号（邮箱 + 会员密码）。 */
  async function bindExistingMmhUser() {
    const emailError = validateEmail();
    if (emailError) { setError(emailError); return; }
    if (!password.trim()) { setError(t("settings.users.error.passwordRequired")); return; }
    setSubmitting(true);
    setError("");
    try {
      const res = await fetch("/api/v1/settings/users/register/bind-existing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: target.id,
          username: email.trim(),
          password: password.trim(),
          // Present only when a binding already exists: that is the repair path
          // for a stale principal id, and it must be requested deliberately.
          ...(target.registrationPrincipalId ? { rebind: true } : {}),
        }),
      });
      const data = await res.json().catch(() => null);
      if (data?.ok) {
        setDone(true);
        onRegistered();
      } else {
        setError(data?.error || t("settings.users.register.error.failed"));
      }
    } catch (error) {
      setError(error instanceof Error && error.message ? error.message : t("settings.users.register.error.network"));
    } finally {
      setSubmitting(false);
    }
  }

  /** 忘记密码：重置 MMH 会员密码后，用新密码直接绑定。 */
  async function resetAndBind() {
    if (!code.trim()) { setError(t("settings.users.register.error.invalidCode")); return; }
    if (password.trim().length < 8) { setError(t("login.mmhReset.error.passwordTooShort")); return; }
    if (password.trim() !== confirmPassword.trim()) { setError(t("login.error.passwordMismatch")); return; }
    setSubmitting(true);
    setError("");
    try {
      // 1) 重置中央 MMH 会员密码。
      const resetRes = await fetch("/api/v1/auth/mmh-password-reset/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), code: code.trim(), newPassword: password.trim() }),
      });
      const resetData = await resetRes.json().catch(() => null);
      if (!resetData?.ok) {
        setError(resetData?.code === "INVALID_OR_EXPIRED_CODE"
          ? t("settings.users.register.error.invalidCode")
          : resetData?.error || t("login.mmhReset.error.failed"));
        return;
      }
      // 2) 用新密码直接绑定。
      const bindRes = await fetch("/api/v1/settings/users/register/bind-existing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: target.id,
          username: email.trim(),
          password: password.trim(),
          ...(target.registrationPrincipalId ? { rebind: true } : {}),
        }),
      });
      const bindData = await bindRes.json().catch(() => null);
      if (bindData?.ok) {
        setDone(true);
        onRegistered();
      } else {
        setError(bindData?.error || t("settings.users.register.error.failed"));
      }
    } catch (error) {
      setError(error instanceof Error && error.message ? error.message : t("settings.users.register.error.network"));
    } finally {
      setSubmitting(false);
    }
  }

  /** 注册新 MMH 账号：验证码 + 会员密码，注册后直接绑定。 */
  async function registerAndBind() {
    if (!code.trim()) { setError(t("settings.users.register.error.invalidCode")); return; }
    if (password.trim().length < 8) { setError(t("login.mmhReset.error.passwordTooShort")); return; }
    if (password.trim() !== confirmPassword.trim()) { setError(t("login.error.passwordMismatch")); return; }
    setSubmitting(true);
    setError("");
    try {
      const res = await fetch("/api/v1/settings/users/register/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: target.id,
          email: email.trim(),
          code: code.trim(),
          mmhPassword: password.trim(),
        }),
      });
      const data = await res.json().catch(() => null);
      if (data?.ok) {
        setDone(true);
        onRegistered();
      } else {
        setError(data?.code === "INVALID_OR_EXPIRED_CODE"
          ? t("settings.users.register.error.invalidCode")
          : data?.error || t("settings.users.register.error.failed"));
      }
    } catch (error) {
      setError(error instanceof Error && error.message ? error.message : t("settings.users.register.error.network"));
    } finally {
      setSubmitting(false);
    }
  }

  

  // 发码后的「验证码 + 两次密码」子表单（忘记密码与注册共用，仅文案/确认回调不同）。
  const codeAndPasswordFields = (
    <>
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1.5">{t("settings.users.register.field.code")}</label>
        <input
          type="text"
          inputMode="numeric"
          maxLength={6}
          className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none tracking-widest"
          value={code}
          onChange={(e) => { setCode(e.target.value.replace(/\D/g, "")); setError(""); }}
          placeholder={t("settings.users.register.placeholder.code")}
          autoFocus
        />
      </div>
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1.5">{t("settings.users.register.field.mmhMemberPassword")}</label>
        <input
          type="password"
          className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
          value={password}
          onChange={(e) => { setPassword(e.target.value); setError(""); }}
          placeholder={t("settings.users.register.placeholder.mmhMemberPassword")}
        />
      </div>
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1.5">{t("settings.users.register.field.confirmMmhMemberPassword")}</label>
        <input
          type="password"
          className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
          value={confirmPassword}
          onChange={(e) => { setConfirmPassword(e.target.value); setError(""); }}
          placeholder={t("settings.users.register.placeholder.mmhMemberPassword")}
          onKeyDown={(e) => { if (e.key === "Enter") void (forgotMode ? resetAndBind() : registerAndBind()); }}
        />
      </div>
    </>
  );

  const emailField = (
    <div>
      <input
        type="email"
        className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
        value={email}
        onChange={(e) => { setEmail(e.target.value); setError(""); }}
        placeholder={t("settings.users.register.placeholder.mmhAccount")}
        autoFocus
      />
    </div>
  );

  return (
    <ModalLayer className="app-modal-backdrop">
      <div className="app-modal-panel modal-width-compact">
        <div className="modal-header shrink-0">
          <div className="text-sm font-semibold text-slate-800">{t("settings.users.register.title")}</div>
          <button type="button" onClick={onClose} className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0" title={t("table.close")} aria-label={t("table.close")}>
            <X className="h-4 w-4 shrink-0" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto space-y-4 p-5">
          {done ? (
            <div className="space-y-4">
              <div className="text-xs text-slate-600">{t("settings.users.register.success", { email })}</div>
              <div className="flex justify-end gap-2">
                <button type="button" className="primary-button h-9 px-4" onClick={onClose}>{t("common.close")}</button>
              </div>
            </div>
          ) : (
            <>
              {error && (
                <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-md px-3 py-2">{error}</div>
              )}
              <FolderTabs
                tabs={[
                  { id: "existing", label: t("settings.users.register.methodExisting") },
                  { id: "email", label: t("settings.users.register.methodEmail") },
                ]}
                activeId={method}
                onChange={(id) => switchMethod(id as "existing" | "email")}
                variant="stretch"
                panelClassName="space-y-4 h-[23rem] overflow-y-auto"
              >
                {method === "existing" ? (
                  <>
                    {emailField}
                    {forgotMode ? (
                      codeSent ? (
                        <>
                          {codeAndPasswordFields}
                          <div className="flex justify-end gap-2">
                            <button type="button" className="primary-button h-9 px-4 disabled:opacity-50"
                              onClick={resetAndBind} disabled={submitting || code.trim().length < 6 || password.trim().length < 8 || confirmPassword.trim().length < 8}>
                              {submitting ? t("settings.users.register.submitting") : t("settings.users.register.confirmResetBind")}
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="flex justify-end gap-2">
                            <button type="button" className="secondary-button h-9 px-4" onClick={() => setForgotMode(false)}>{t("common.cancel")}</button>
                            <button type="button" className="primary-button h-9 px-4 disabled:opacity-50"
                              onClick={sendResetCode} disabled={sending || !email.trim()}>
                              {sending ? t("settings.users.register.submitting") : t("settings.users.register.sendCode")}
                            </button>
                          </div>
                        </>
                      )
                    ) : (
                      <>
                        <div>
                          <input
                            type="password"
                            className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
                            value={password}
                            onChange={(e) => { setPassword(e.target.value); setError(""); }}
                            placeholder={t("settings.users.register.placeholder.mmhPassword")}
                          />
                        </div>
                        <div className="flex justify-end gap-2">
                          <button type="button" className="primary-button h-9 px-4 disabled:opacity-50"
                            onClick={bindExistingMmhUser} disabled={submitting || !email.trim() || !password.trim()}>
                            {submitting ? t("settings.users.register.submitting") : t("settings.users.register.bindMmh")}
                          </button>
                        </div>
                        <button
                          type="button"
                          className="w-full text-xs text-slate-500 hover:text-slate-700"
                          onClick={() => { setForgotMode(true); setError(""); setCodeSent(false); }}
                        >
                          {t("login.forgotPassword")}
                        </button>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    {emailField}
                    {codeSent ? (
                      <>
                        {codeAndPasswordFields}
                        <div className="flex justify-end gap-2">
                          <button type="button" className="primary-button h-9 px-4 disabled:opacity-50"
                            onClick={registerAndBind} disabled={submitting || code.trim().length < 6 || password.trim().length < 8 || confirmPassword.trim().length < 8}>
                            {submitting ? t("settings.users.register.submitting") : t("settings.users.register.confirmRegisterBind")}
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="flex justify-end gap-2">
                        <button type="button" className="primary-button h-9 px-4 disabled:opacity-50"
                          onClick={sendRegisterCode} disabled={sending || !email.trim()}>
                          {sending ? t("settings.users.register.submitting") : t("settings.users.register.sendCode")}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </FolderTabs>
            </>
          )}
        </div>
      </div>
    </ModalLayer>
  );
}

export default function UsersPage() {
  const { t } = useI18n();
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [canManageUsers, setCanManageUsers] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [showModal, setShowModal] = useState(false);
  const [editingUser, setEditingUser] = useState<ManagedUser | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ManagedUser | null>(null);
  const [deletePassword, setDeletePassword] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [unbindTarget, setUnbindTarget] = useState<ManagedUser | null>(null);
  const [unbindError, setUnbindError] = useState("");
  const [unbinding, setUnbinding] = useState(false);
  const [savingSessionUserId, setSavingSessionUserId] = useState("");
  const [registerTarget, setRegisterTarget] = useState<ManagedUser | null>(null);
  const [fnosBindTarget, setFnosBindTarget] = useState<ManagedUser | null>(null);
  const [passwordSetTarget, setPasswordSetTarget] = useState<ManagedUser | null>(null);
  // fnOS passwordless login only exists inside the native fnOS app environment
  // (the unified gateway injects `X-Trim-*` headers there). Synology, Docker and
  // Windows builds have no fnOS capability at all, so every fnOS-related control
  // must stay hidden unless the backend reports a fnOS deployment.
  const [isFnosEnvironment, setIsFnosEnvironment] = useState(false);
  // 当前网关注入的飞牛用户名（如 jsbyfubin），用于预填「绑定飞牛用户」输入框。
  const [gatewayFnosUser, setGatewayFnosUser] = useState<string | null>(null);
  // Whether MMH membership is usable on this deployment (server has a
  // registration service). Optimistic default like the fnOS flags: a missing or
  // older response must not hide controls that work.
  const [mmhEnabled, setMmhEnabled] = useState(true);

  /**
   * Tooltip for the MMH status pill: names the MMH account this user is bound
   * to.
   *
   * `registrationEmail` — the address the central service verified when the
   * binding was made — is the only address that belongs here. Falling back to
   * `email` is what made this tooltip appear to "follow" an email edit, and the
   * fallback also implied the local contact field was part of the identity. A
   * binding with no recorded address says so; repairing it is a re-verification,
   * not a lookup.
   */
  function mmhStatusHint(u: ManagedUser): string {
    if (!u.registrationPrincipalId) return t("settings.users.status.mmhUnboundHint");
    const address = u.registrationEmail?.trim();
    return address
      ? t("settings.users.status.mmhAccountHint", { email: address })
      : t("settings.users.status.mmhAccountUnknownHint");
  }

  useEffect(() => {
    fetchUsers();
  }, []);

  async function fetchUsers() {
    try {
      const res = await fetch("/api/v1/settings/users");
      const text = await res.text();
      let data: { ok?: boolean; users?: ManagedUser[]; isFnosEnvironment?: boolean; gatewayFnosUser?: string | null; canManageUsers?: boolean; mmhEnabled?: boolean; error?: string } | { raw: string } = { raw: "" };
      try {
        data = JSON.parse(text) as { ok?: boolean; users?: ManagedUser[]; isFnosEnvironment?: boolean; gatewayFnosUser?: string | null; canManageUsers?: boolean; mmhEnabled?: boolean; error?: string };
      } catch {
        data = { raw: text.slice(0, 200) };
      }
      if ("ok" in data && data.ok && Array.isArray(data.users)) {
        setUsers(data.users);
        setCanManageUsers(data.canManageUsers === true);
        setIsFnosEnvironment(data.isFnosEnvironment === true);
        setGatewayFnosUser(typeof data.gatewayFnosUser === "string" && data.gatewayFnosUser ? data.gatewayFnosUser : null);
        setMmhEnabled(data.mmhEnabled !== false);
        setLoadError("");
      } else {
        setUsers([]);
        setCanManageUsers(false);
        setIsFnosEnvironment(false);
        setGatewayFnosUser(null);
        const hint = "ok" in data ? (data.error || t("settings.users.requestFailed", { status: res.status })) : t("settings.users.requestFailed", { status: res.status });
        setLoadError(hint);
      }
    } catch {
      setUsers([]);
      setCanManageUsers(false);
      setIsFnosEnvironment(false);
      setGatewayFnosUser(null);
      setLoadError(t("settings.users.networkError"));
    }
  }

  async function handleSave(data: { name: string; email?: string; role: string; password?: string }) {
    try {
      const url = "/api/v1/settings/users";
      const body = editingUser
        ? { id: editingUser.id, name: data.name, email: data.email ?? "", role: data.role, password: data.password }
        : data;
      const res = await fetch(url, {
        method: editingUser ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await res.json().catch(() => null);
      if (result?.ok) {
        // Setting a local password turns a fnOS-bound or MMH-only account into
        // a locally-verifiable one. The verification dialogs cache the account's
        // credential kind for the whole client session, so drop it here — else a
        // fnOS user who just set a local password keeps seeing the "go set a
        // local password" notice in every sensitive-operation dialog until reload.
        if (data.password) resetCredentialKindCache();
        await fetchUsers();
        void notifySettingsDataChanged({ scope: "accounts", reason: "settings-users:save", prefetch: true });
        setShowModal(false);
        setEditingUser(null);
      } else {
        window.alert(result?.error || (editingUser ? t("settings.users.updateFailed") : t("settings.users.addFailed")));
      }
    } catch { window.alert(editingUser ? t("settings.users.updateFailed") : t("settings.users.addFailed")); }
  }

  async function handleDelete() {
    if (!deleteTarget || deleting) return;
    if (!deletePassword.trim()) {
      setDeleteError(t("settings.users.delete.passwordRequired"));
      return;
    }
    setDeleting(true);
    setDeleteError("");
    try {
      const res = await fetch(`/api/v1/settings/users?id=${encodeURIComponent(deleteTarget.id)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: deletePassword }),
      });
      const result = await res.json().catch(() => null);
      if (result?.ok) {
        setDeleteTarget(null);
        setDeletePassword("");
        await fetchUsers();
        void notifySettingsDataChanged({ scope: "accounts", reason: "settings-users:delete", prefetch: true });
      } else {
        setDeleteError(result?.error || t("settings.users.deleteFailed"));
      }
    } catch {
      setDeleteError(t("settings.users.deleteFailed"));
    } finally {
      setDeleting(false);
    }
  }

  /**
   * Removes the MMH binding, leaving the local account intact.
   *
   * The user keeps their local name, password and contact email — only the link
   * to the MMH account goes away, so this is the right action for "this MMH
   * account is not this person" (a shared address, a membership that belongs to
   * somebody else) where deleting the account would be wrong.
   */
  async function handleUnbind() {
    if (!unbindTarget || unbinding) return;
    setUnbinding(true);
    setUnbindError("");
    try {
      const res = await fetch("/api/v1/settings/users/unbind-mmh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: unbindTarget.id }),
      });
      const result = await res.json().catch(() => null);
      if (result?.ok) {
        setUnbindTarget(null);
        await fetchUsers();
      } else {
        setUnbindError(result?.error || t("settings.users.unbind.failed"));
      }
    } catch {
      setUnbindError(t("settings.users.unbind.failed"));
    } finally {
      setUnbinding(false);
    }
  }

  async function saveUserSessionDays(user: ManagedUser, next: number) {
    const prevUsers = users;
    setSavingSessionUserId(user.id);
    setUsers((items) => items.map((item) => item.id === user.id ? { ...item, sessionDays: next } : item));
    try {
      const res = await fetch("/api/v1/settings/users", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: user.id, sessionDays: next }),
      });
      const data = await res.json();
      if (!data.ok) {
        setUsers(prevUsers);
        window.alert(data.error || t("settings.users.saveFailed"));
      }
    } catch {
      setUsers(prevUsers);
      window.alert(t("settings.users.saveFailed"));
    } finally {
      setSavingSessionUserId("");
    }
  }

  /**
   * 没有任何找回通道（邮箱 / MMH / 飞牛）的账号。
   *
   * 用户裁定（2026-11-24）：这里必须直说风险 —— 忘记密码没人能替他改，唯一的管理员
   * 忘了密码，整套账簿就再也打不开。判定口径与通知栏共用 `hasAccountRecovery`。
   */
  const recoveryRiskUsers = usersMissingAccountRecovery(users);
  const removableUserCount = users.filter((u) => !u.isSystem).length;

  return (
    <div className="space-y-4">
      <SettingsPageHeader
        title={t("settings.users.title")}
        description={t("settings.users.description")}
        count={users.length}
      />

      {recoveryRiskUsers.length > 0 && (
        <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          <div className="space-y-1">
            <p className="font-medium">{t("settings.users.recoveryWarning.title")}</p>
            <p className="leading-relaxed">
              {t("settings.users.recoveryWarning.body", {
                names: recoveryRiskUsers.map((user) => user.name).join(", "),
              })}
            </p>
          </div>
        </div>
      )}

      {loadError && (
        <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-md px-3 py-2">
          {loadError}
        </div>
      )}

      <SettingsSection
        title={t("settings.users.list")}
        count={users.length}
        actions={
          canManageUsers ? (
            <SettingsPrimaryAddButton onClick={() => { setEditingUser(null); setShowModal(true); }}>
              {t("settings.users.add")}
            </SettingsPrimaryAddButton>
          ) : null
        }
      >
        <SettingsTable minWidth={820} maxWidth="full" className="hidden desktop:block">
          {/* 列宽：状态列要放下「系统 / 本地用户 / 飞牛免密 / MMH 用户」四枚胶囊，
              是这一行里最长的内容，所以从用户/邮箱/登录保留各让出一点给它。 */}
          <colgroup>
            <col className="w-[13%]" />
            <col className="w-[17%]" />
            <col className="w-[13%]" />
            <col className="w-[13%]" />
            <col className="w-[34%]" />
            <col className="w-[10%]" />
          </colgroup>
          <thead className="sticky top-0 z-10">
            <tr>
              <SettingsTh>{t("settings.users.col.user")}</SettingsTh>
              <SettingsTh>{t("settings.users.col.email")}</SettingsTh>
              <SettingsTh>{t("settings.users.col.session")}</SettingsTh>
              <SettingsTh>{t("settings.users.col.role")}</SettingsTh>
              <SettingsTh>{t("settings.users.col.status")}</SettingsTh>
              <SettingsTh align="right">{t("settings.users.col.actions")}</SettingsTh>
            </tr>
          </thead>
          <tbody>
            {users.length > 0 ? users.map((u) => (
              <tr key={u.id} className="hover:bg-slate-50">
                <SettingsTd className="text-sm">
                  <div className="min-w-0">
                    <div className="truncate font-medium text-slate-800">{u.name}</div>
                  </div>
                </SettingsTd>
                <SettingsTd className="text-sm">
                  <div className="truncate text-slate-600">{u.email || "—"}</div>
                </SettingsTd>
                <SettingsTd>
                  <select
                    value={u.sessionDays ?? 30}
                    onChange={(event) => void saveUserSessionDays(u, Number(event.target.value))}
                    disabled={!canManageUsers || savingSessionUserId === u.id}
                    className="h-8 w-full rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-700 outline-none disabled:opacity-60"
                    title={t("settings.users.sessionDaysTitle")}
                  >
                    {SESSION_DAY_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </SettingsTd>
                <SettingsTd>
                  <span className={`rounded-full px-2 py-0.5 text-xs ${
                    u.role === "admin"
                      ? "bg-blue-50 text-blue-700"
                      : u.role === "viewer"
                        ? "bg-amber-50 text-amber-700"
                        : "bg-slate-100 text-slate-500"
                  }`}>
                    {u.role === "admin"
                      ? t("settings.users.role.admin")
                      : u.role === "viewer"
                        ? t("settings.users.role.viewer")
                        : t("settings.users.role.user")}
                  </span>
                </SettingsTd>
                <SettingsTd>
                  <div className="flex flex-nowrap items-center gap-1 whitespace-nowrap">
                    {/* 状态列只标注「不普通」的身份：系统管理员。普通用户不再占一个
                        「普通用户」胶囊 —— 那是默认状态，标出来只是噪音。 */}
                    {u.isSystem ? (
                      <span className="rounded-full border border-emerald-700 bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-800">{t("settings.users.status.system")}</span>
                    ) : null}
                    {u.hasPassword ? (
                      <span className="rounded-full border border-slate-700 bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-800">
                        {t("settings.users.status.local")}
                      </span>
                    ) : canManageUsers ? (
                      <button
                        type="button"
                        className="cursor-pointer rounded-full border border-dashed border-slate-400 bg-white px-2 py-0.5 text-xs font-medium text-slate-500 transition-colors hover:border-slate-700 hover:bg-slate-100 hover:text-slate-800"
                        title={t("settings.users.bindLocal")}
                        onClick={() => setPasswordSetTarget(u)}
                      >
                        {t("settings.users.status.localBind")}
                      </button>
                    ) : (
                      <span className="rounded-full border border-dashed border-slate-400 bg-white px-2 py-0.5 text-xs font-medium text-slate-400">
                        {t("settings.users.status.localBind")}
                      </span>
                    )}
                    {isFnosEnvironment ? (
                      <span className={`rounded-full border px-2 py-0.5 text-xs font-medium ${u.fnosUid
                        ? "border-sky-700 bg-sky-50 text-sky-800"
                        : "border-dashed border-sky-300 bg-white text-sky-400"
                      }`}>
                        {t("settings.users.status.fnos")}
                      </span>
                    ) : null}
                    {mmhEnabled ? (
                      u.registrationPrincipalId ? (
                        canManageUsers ? (
                          /* 用户裁定（2026-12-25）：已绑定显示「×」胶囊，管理员可点。
                              飞牛绑定用户弹确认解绑；本地密码用户弹窗内说明不能解绑。 */
                          <button
                            type="button"
                            className="cursor-pointer rounded-full border border-violet-700 bg-violet-50 px-2 py-0.5 text-xs font-medium text-violet-800 transition-colors hover:bg-violet-100"
                            title={mmhStatusHint(u)}
                            onClick={() => {
                              setUnbindTarget(u);
                              setUnbindError("");
                            }}
                          >
                            {t("settings.users.status.mmhUnbind")}
                          </button>
                        ) : (
                          <span
                            className="rounded-full border border-violet-700 bg-violet-50 px-2 py-0.5 text-xs font-medium text-violet-800"
                            title={mmhStatusHint(u)}
                          >
                            {t("settings.users.status.mmhUnbind")}
                          </span>
                        )
                      ) : canManageUsers ? (
                        /* 未绑定：虚线胶囊可点，直接打开绑定 MMH 弹窗 */
                        <button
                          type="button"
                          className="cursor-pointer rounded-full border border-dashed border-violet-400 bg-white px-2 py-0.5 text-xs font-medium text-violet-500 transition-colors hover:border-violet-600 hover:bg-violet-50 hover:text-violet-700"
                          title={mmhStatusHint(u)}
                          onClick={() => setRegisterTarget(u)}
                        >
                          {t("settings.users.status.mmh")}
                        </button>
                      ) : (
                        <span
                          className="rounded-full border border-dashed border-violet-300 bg-white px-2 py-0.5 text-xs font-medium text-violet-400"
                          title={mmhStatusHint(u)}
                        >
                          {t("settings.users.status.mmh")}
                        </span>
                      )
                    ) : null}
                  </div>
                </SettingsTd>
                <SettingsTd align="right">
                  {canManageUsers ? (
                    <SettingsRowActions>
                      <SettingsActionButton
                        label={t("settings.users.edit")}
                        variant="edit"
                        onClick={() => { setEditingUser(u); setShowModal(true); }}
                      />
                      {mmhEnabled && (
                        <SettingsActionButton
                          // A bound account still needs this entry: re-verifying
                          // the membership password is the only way to repair a
                          // binding whose principal id the registration service
                          // no longer recognises (MMH_BINDING_STALE), and the
                          // central service's answer is what gets written back.
                          label={t(u.registrationPrincipalId
                            ? "settings.users.rebind"
                            : "settings.users.register")}
                          variant="default"
                          icon={<UserRoundPlus className="h-3.5 w-3.5" />}
                          onClick={() => setRegisterTarget(u)}
                        />
                      )}
                      {isFnosEnvironment && !u.fnosUid && (
                        <SettingsActionButton
                          label={t("settings.users.register.bindFnid")}
                          variant="default"
                          icon={<UserRoundCheck className="h-3.5 w-3.5" />}
                          onClick={() => setFnosBindTarget(u)}
                        />
                      )}
                      {!u.isSystem ? (
                        <SettingsActionButton
                          label={t("settings.users.delete")}
                          variant="delete"
                          disabled={removableUserCount <= 1}
                          title={removableUserCount <= 1 ? t("settings.users.delete.lastUserBlocked") : undefined}
                          onClick={() => {
                            setDeleteTarget(u);
                            setDeletePassword("");
                            setDeleteError("");
                          }}
                        />
                      ) : null}
                    </SettingsRowActions>
                  ) : null}
                </SettingsTd>
              </tr>
            )) : (
              <SettingsEmptyRow colSpan={6}>{t("settings.users.empty")}</SettingsEmptyRow>
            )}
          </tbody>
        </SettingsTable>

        {/* 手机：每条用户一张卡片 —— 六列表格在窄屏会把列头和操作按钮挤成竖排 */}
        <ul className="divide-y divide-slate-100 overflow-hidden rounded-md border border-slate-200 bg-white desktop:hidden">
          {users.length > 0 ? (
            users.map((u) => (
              <li key={u.id} className="px-3 py-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-slate-800">{u.name}</div>
                    <div className="truncate text-xs text-slate-500">{u.email || "—"}</div>
                  </div>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] ${u.role === "admin"
                    ? "bg-blue-50 text-blue-700"
                    : u.role === "viewer"
                      ? "bg-amber-50 text-amber-700"
                      : "bg-slate-100 text-slate-500"
                  }`}>
                    {u.role === "admin"
                      ? t("settings.users.role.admin")
                      : u.role === "viewer"
                        ? t("settings.users.role.viewer")
                        : t("settings.users.role.user")}
                  </span>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1">
                  {u.isSystem ? (
                    <span className="rounded-full border border-emerald-700 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">{t("settings.users.status.system")}</span>
                  ) : null}
                  {u.hasPassword ? (
                    <span className="rounded-full border border-slate-700 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-800">
                      {t("settings.users.status.local")}
                    </span>
                  ) : canManageUsers ? (
                    <button
                      type="button"
                      className="cursor-pointer rounded-full border border-dashed border-slate-400 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-500 transition-colors hover:border-slate-700 hover:bg-slate-100 hover:text-slate-800"
                      title={t("settings.users.bindLocal")}
                      onClick={() => setPasswordSetTarget(u)}
                    >
                      {t("settings.users.status.localBind")}
                    </button>
                  ) : (
                    <span className="rounded-full border border-dashed border-slate-400 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-400">
                      {t("settings.users.status.localBind")}
                    </span>
                  )}
                  {isFnosEnvironment ? (
                    <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${u.fnosUid
                      ? "border-sky-700 bg-sky-50 text-sky-800"
                      : "border-dashed border-sky-300 bg-white text-sky-400"
                    }`}>
                      {t("settings.users.status.fnos")}
                    </span>
                  ) : null}
                  {mmhEnabled ? (
                    u.registrationPrincipalId ? (
                      canManageUsers ? (
                        <button
                          type="button"
                          className="cursor-pointer rounded-full border border-violet-700 bg-violet-50 px-2 py-0.5 text-[11px] font-medium text-violet-800 transition-colors hover:bg-violet-100"
                          title={mmhStatusHint(u)}
                          onClick={() => {
                            setUnbindTarget(u);
                            setUnbindError("");
                          }}
                        >
                          {t("settings.users.status.mmhUnbind")}
                        </button>
                      ) : (
                        <span
                          className="rounded-full border border-violet-700 bg-violet-50 px-2 py-0.5 text-[11px] font-medium text-violet-800"
                          title={mmhStatusHint(u)}
                        >
                          {t("settings.users.status.mmhUnbind")}
                        </span>
                      )
                    ) : canManageUsers ? (
                      <button
                        type="button"
                        className="cursor-pointer rounded-full border border-dashed border-violet-400 bg-white px-2 py-0.5 text-[11px] font-medium text-violet-500 transition-colors hover:border-violet-600 hover:bg-violet-50 hover:text-violet-700"
                        title={mmhStatusHint(u)}
                        onClick={() => setRegisterTarget(u)}
                      >
                        {t("settings.users.status.mmh")}
                      </button>
                    ) : (
                      <span
                        className="rounded-full border border-dashed border-violet-300 bg-white px-2 py-0.5 text-[11px] font-medium text-violet-400"
                        title={mmhStatusHint(u)}
                      >
                        {t("settings.users.status.mmh")}
                      </span>
                    )
                  ) : null}
                </div>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <select
                    value={u.sessionDays ?? 30}
                    onChange={(event) => void saveUserSessionDays(u, Number(event.target.value))}
                    disabled={!canManageUsers || savingSessionUserId === u.id}
                    className="h-7 w-24 shrink-0 rounded-md border border-slate-200 bg-white px-1.5 text-[11px] text-slate-700 outline-none disabled:opacity-60"
                    title={t("settings.users.sessionDaysTitle")}
                  >
                    {SESSION_DAY_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                  {canManageUsers ? (
                    <div className="flex flex-wrap items-center justify-end gap-1.5">
                      <SettingsActionButton
                        label={t("settings.users.edit")}
                        variant="edit"
                        onClick={() => { setEditingUser(u); setShowModal(true); }}
                      />
                      {mmhEnabled && (
                        <SettingsActionButton
                          label={t(u.registrationPrincipalId
                            ? "settings.users.rebind"
                            : "settings.users.register")}
                          variant="default"
                          icon={<UserRoundPlus className="h-3.5 w-3.5" />}
                          onClick={() => setRegisterTarget(u)}
                        />
                      )}
                      {isFnosEnvironment && !u.fnosUid && (
                        <SettingsActionButton
                          label={t("settings.users.register.bindFnid")}
                          variant="default"
                          icon={<UserRoundCheck className="h-3.5 w-3.5" />}
                          onClick={() => setFnosBindTarget(u)}
                        />
                      )}
                      {!u.isSystem ? (
                        <SettingsActionButton
                          label={t("settings.users.delete")}
                          variant="delete"
                          disabled={removableUserCount <= 1}
                          title={removableUserCount <= 1 ? t("settings.users.delete.lastUserBlocked") : undefined}
                          onClick={() => {
                            setDeleteTarget(u);
                            setDeletePassword("");
                            setDeleteError("");
                          }}
                        />
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </li>
            ))
          ) : (
            <li className="px-4 py-10 text-center text-sm text-slate-400">{t("settings.users.empty")}</li>
          )}
        </ul>
      </SettingsSection>

      {showModal && (
        <UserModal
          initial={editingUser ?? undefined}
          users={users}
          mmhEnabled={mmhEnabled}
          onSave={handleSave}
          onCancel={() => { setShowModal(false); setEditingUser(null); }}
          onMmhAdded={() => {
            setShowModal(false);
            setEditingUser(null);
            void fetchUsers();
          }}
        />
      )}

      {isFnosEnvironment && fnosBindTarget && (
        <FnosBindModal
          target={fnosBindTarget}
          currentGatewayUser={gatewayFnosUser}
          onClose={() => setFnosBindTarget(null)}
          onBound={() => void fetchUsers()}
        />
      )}

      {passwordSetTarget && (
        <PasswordSetModal
          target={passwordSetTarget}
          onClose={() => setPasswordSetTarget(null)}
          onSaved={() => void fetchUsers()}
        />
      )}

      {mmhEnabled && registerTarget && (
        <RegisterModal
          target={registerTarget}
          onClose={() => setRegisterTarget(null)}
          onRegistered={() => void fetchUsers()}
        />
      )}

      {deleteTarget && (
        <ModalLayer className="app-modal-backdrop">
          <div className="app-modal-panel modal-width-compact">
            <div className="modal-header shrink-0">
              <div className="text-sm font-semibold text-slate-800">{t("settings.users.delete")}</div>
              <button
                type="button"
                onClick={() => {
                  setDeleteTarget(null);
                  setDeletePassword("");
                  setDeleteError("");
                }}
                className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
                disabled={deleting}
                title={t("table.close")}
                aria-label={t("table.close")}
              >
                <X className="h-4 w-4 shrink-0" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto space-y-4 p-5">
              <div className="text-xs text-slate-500">{t("settings.users.delete.passwordHint")}</div>
              <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
                {t("settings.users.delete.confirm", { name: deleteTarget.name })}
              </div>
              <CredentialPasswordField
                value={deletePassword}
                onChange={(value) => { setDeletePassword(value); setDeleteError(""); }}
                inputClassName="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
                labelClassName="text-xs font-medium text-slate-600"
                autoFocus
              />
              {deleteError && (
                <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600">{deleteError}</div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  className="h-9 rounded-md bg-red-600 px-4 text-sm text-white hover:bg-red-700 disabled:opacity-50"
                  onClick={handleDelete}
                  disabled={deleting || !deletePassword.trim()}
                >
                  {deleting ? t("settings.users.deleting") : t("settings.users.confirmDelete")}
                </button>
              </div>
            </div>
          </div>
        </ModalLayer>
      )}

      {unbindTarget && (
        <ModalLayer className="app-modal-backdrop">
          <div className="app-modal-panel modal-width-compact">
            <div className="modal-header shrink-0">
              <div className="text-sm font-semibold text-slate-800">{t("settings.users.unbind")}</div>
              <button
                type="button"
                onClick={() => {
                  setUnbindTarget(null);
                  setUnbindError("");
                }}
                className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
                disabled={unbinding}
                title={t("table.close")}
                aria-label={t("table.close")}
              >
                <X className="h-4 w-4 shrink-0" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto space-y-4 p-5">
              <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
                {t("settings.users.unbind.confirm", { name: unbindTarget.name })}
              </div>
              {unbindError && (
                <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600">{unbindError}</div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  className="h-9 rounded-md bg-red-600 px-4 text-sm text-white hover:bg-red-700 disabled:opacity-50"
                  onClick={handleUnbind}
                  disabled={unbinding}
                >
                  {unbinding ? t("settings.users.deleting") : t("settings.users.unbind.confirmButton")}
                </button>
              </div>
            </div>
          </div>
        </ModalLayer>
      )}
    </div>
  );
}
