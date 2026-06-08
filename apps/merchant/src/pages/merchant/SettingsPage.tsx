import { Button } from "../../components/ui/Button";
import { PageTitle } from "../../components/ui/PageTitle";
import type { Notice } from "../../types/merchant";
import { useState } from "react";

const SETTINGS_KEY = "livebidx.merchant.settings";

type MerchantSettings = {
  shopName: string;
  contact: string;
  defaultDuration: string;
  defaultIncrement: string;
  defaultAutoExtend: string;
  paymentTimeout: string;
  notifications: Record<string, boolean>;
  bidRateLimit: string;
  duplicateRequestRule: string;
  abnormalAuctionRule: string;
};

const defaultSettings: MerchantSettings = {
  shopName: "",
  contact: "",
  defaultDuration: "60分钟",
  defaultIncrement: "￥10",
  defaultAutoExtend: "20秒",
  paymentTimeout: "15分钟",
  notifications: {
    出价通知: true,
    成交通知: true,
    支付通知: true,
    异常通知: true
  },
  bidRateLimit: "3秒/次",
  duplicateRequestRule: "同设备短时间重复请求拦截",
  abnormalAuctionRule: "高频出价与异常延时提醒"
};

function loadSettings() {
  const saved = localStorage.getItem(SETTINGS_KEY);
  if (!saved) return defaultSettings;
  try {
    return { ...defaultSettings, ...JSON.parse(saved) } as MerchantSettings;
  } catch {
    localStorage.removeItem(SETTINGS_KEY);
    return defaultSettings;
  }
}

export function SettingsPage({ onNotice }: { onNotice: (text: string, tone?: Notice["tone"]) => void }) {
  const [settings, setSettings] = useState<MerchantSettings>(loadSettings);
  function update<K extends keyof MerchantSettings>(key: K, value: MerchantSettings[K]) {
    setSettings((current) => ({ ...current, [key]: value }));
  }

  function save() {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    onNotice("设置已保存");
  }

  function reset() {
    setSettings(defaultSettings);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(defaultSettings));
    onNotice("已恢复默认设置", "warning");
  }

  return (
    <>
      <PageTitle title="设置" />
      <section className="panel settings-panel">
        <h2>店铺信息设置</h2>
        <div className="form-grid two">
          <label>
            店铺名称
            <input value={settings.shopName} onChange={(event) => update("shopName", event.target.value)} placeholder="请输入店铺名称" />
          </label>
          <label>
            联系方式
            <input value={settings.contact} onChange={(event) => update("contact", event.target.value)} placeholder="请输入联系方式" />
          </label>
        </div>
      </section>
      <section className="panel settings-panel">
        <h2>默认竞拍规则设置</h2>
        <div className="form-grid four-cols">
          <label>默认竞拍时长<input value={settings.defaultDuration} onChange={(event) => update("defaultDuration", event.target.value)} placeholder="例如：60分钟" /></label>
          <label>默认加价幅度<input value={settings.defaultIncrement} onChange={(event) => update("defaultIncrement", event.target.value)} placeholder="例如：￥10" /></label>
          <label>默认自动延时<input value={settings.defaultAutoExtend} onChange={(event) => update("defaultAutoExtend", event.target.value)} placeholder="例如：20秒" /></label>
          <label>支付超时时间<input value={settings.paymentTimeout} onChange={(event) => update("paymentTimeout", event.target.value)} placeholder="例如：15分钟" /></label>
        </div>
      </section>
      <section className="panel settings-panel">
        <h2>通知设置</h2>
        <div className="switch-grid">
          {["出价通知", "成交通知", "支付通知", "异常通知"].map((item) => (
            <label key={item}>
              {item}
              <input
                type="checkbox"
                checked={settings.notifications[item] ?? false}
                onChange={(event) => update("notifications", { ...settings.notifications, [item]: event.target.checked })}
              />
            </label>
          ))}
        </div>
      </section>
      <section className="panel settings-panel">
        <h2>风控设置</h2>
        <div className="form-grid three">
          <label>单用户出价频率限制<input value={settings.bidRateLimit} onChange={(event) => update("bidRateLimit", event.target.value)} placeholder="例如：3秒/次" /></label>
          <label>重复请求拦截<input value={settings.duplicateRequestRule} onChange={(event) => update("duplicateRequestRule", event.target.value)} placeholder="请选择或输入规则" /></label>
          <label>异常竞拍提醒<input value={settings.abnormalAuctionRule} onChange={(event) => update("abnormalAuctionRule", event.target.value)} placeholder="请选择或输入规则" /></label>
        </div>
        <div className="button-row">
          <Button tone="primary" onClick={save}>保存设置</Button>
          <Button onClick={reset}>重置默认值</Button>
        </div>
      </section>
    </>
  );
}
