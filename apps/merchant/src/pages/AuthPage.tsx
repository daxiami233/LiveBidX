import { FormEvent, useEffect, useState } from "react";
import { Gavel, KeyRound, LockKeyhole, Mail, PlayCircle, ShieldCheck, UserRound } from "lucide-react";
import { login, register, resetPassword, sendVerificationCode, type AuthResponse } from "../api/client";

type AuthPageProps = {
  onAuthenticated: (response: AuthResponse) => void;
  initialMode?: "login" | "register";
};

export function AuthPage({ onAuthenticated, initialMode = "login" }: AuthPageProps) {
  const [mode, setMode] = useState<"login" | "register" | "reset">(initialMode);
  const [nickname, setNickname] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sendingCode, setSendingCode] = useState(false);
  const [codeCountdown, setCodeCountdown] = useState(0);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (codeCountdown <= 0) return;
    const timer = window.setTimeout(() => setCodeCountdown((value) => value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [codeCountdown]);

  function switchMode(nextMode: "login" | "register" | "reset") {
    setMode(nextMode);
    setMessage(null);
    setCode("");
  }

  async function handleSendCode() {
    setMessage(null);

    if (!email.trim()) {
      setMessage("请先填写邮箱");
      return;
    }

    setSendingCode(true);
    try {
      const response = await sendVerificationCode(email, mode === "reset" ? "RESET_PASSWORD" : "REGISTER");
      setMessage(response.message);
      setCodeCountdown(60);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "验证码发送失败，请稍后重试");
    } finally {
      setSendingCode(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage(null);
    const normalizedEmail = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      setMessage("请输入有效邮箱");
      return;
    }
    if (password.length < 6) {
      setMessage("密码至少 6 位");
      return;
    }
    if (mode === "register" && !nickname.trim()) {
      setMessage("请填写商家名称");
      return;
    }
    if (mode !== "login" && !/^\d{6}$/.test(code.trim())) {
      setMessage("请输入 6 位邮箱验证码");
      return;
    }
    setSubmitting(true);

    try {
      if (mode === "reset") {
        const response = await resetPassword(normalizedEmail, code, password);
        setMessage(response.message);
        setPassword("");
        setCode("");
        setMode("login");
        return;
      }

      const response = mode === "login" ? await login(normalizedEmail, password) : await register(nickname, normalizedEmail, password, code);
      onAuthenticated(response);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "登录失败，请稍后重试");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="auth-shell">
      <section className="auth-visual">
        <div className="auth-brand">
          <span className="logo-mark">
            <PlayCircle size={30} fill="currentColor" />
          </span>
          <strong>直播助手</strong>
        </div>
        <div>
          <h1>商家直播竞拍工作台</h1>
          <p>统一管理直播场次、竞拍商品、成交订单和经营复盘，让每一场直播都有清晰的下一步。</p>
        </div>
        <div className="auth-highlights">
          <span>
            <ShieldCheck size={18} />
            登录后查看经营数据与订单状态
          </span>
          <span>
            <Gavel size={18} />
            支持直播场次、拍品队列和竞拍规则管理
          </span>
          <span>
            <LockKeyhole size={18} />
            账号数据仅对已授权商家可见
          </span>
        </div>
      </section>

      <section className="auth-card">
        <div className="auth-card-head">
          <span>
            <Gavel size={22} />
          </span>
          <div>
            <h2>{mode === "reset" ? "重置商家密码" : mode === "login" ? "登录商家后台" : "注册商家账号"}</h2>
            <p>{mode === "reset" ? "通过邮箱验证码重置密码" : mode === "login" ? "继续处理直播竞拍业务" : "创建账号后直接进入后台"}</p>
          </div>
        </div>

        <div className="auth-tabs">
          <button className={mode === "login" ? "active" : ""} onClick={() => switchMode("login")} type="button">登录</button>
          <button className={mode === "register" ? "active" : ""} onClick={() => switchMode("register")} type="button">注册</button>
        </div>

        <form className="auth-form" onSubmit={handleSubmit}>
          {mode === "register" && (
            <label>
              <span>商家名称</span>
              <div>
                <UserRound size={18} />
                <input value={nickname} onChange={(event) => setNickname(event.target.value)} placeholder="请输入商家名称" />
              </div>
            </label>
          )}
          <label>
            <span>邮箱</span>
            <div>
              <Mail size={18} />
              <input type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="请输入邮箱" />
            </div>
          </label>
          <label>
            <span>{mode === "reset" ? "新密码" : "密码"}</span>
            <div>
              <LockKeyhole size={18} />
              <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="至少 6 位密码" />
            </div>
          </label>
          {mode !== "login" && (
            <label>
              <span>邮箱验证码</span>
              <div className="auth-code-row">
                <KeyRound size={18} />
                <input value={code} onChange={(event) => setCode(event.target.value)} inputMode="numeric" maxLength={6} placeholder="请输入 6 位验证码" />
                <button type="button" disabled={sendingCode || codeCountdown > 0} onClick={handleSendCode}>
                  {codeCountdown > 0 ? `${codeCountdown}秒` : sendingCode ? "发送中" : "获取验证码"}
                </button>
              </div>
            </label>
          )}

          {message && <p className="auth-error">{message}</p>}

          <button className="btn primary auth-submit" disabled={submitting} type="submit">
            {submitting ? "处理中..." : mode === "reset" ? "重置密码" : mode === "login" ? "登录" : "注册并进入"}
          </button>
          {mode === "login" && (
            <button className="auth-link" type="button" onClick={() => switchMode("reset")}>
              忘记密码？
            </button>
          )}
          {mode === "reset" && (
            <button className="auth-link" type="button" onClick={() => switchMode("login")}>
              返回登录
            </button>
          )}
        </form>
      </section>
    </main>
  );
}
