import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { BarChart3, Gavel, UsersRound, WalletCards } from "lucide-react";
import { fetchLiveMetrics, type BackendLiveMetricPoint } from "../../api/client";
import { Button } from "../../components/ui/Button";
import { MetricCard } from "../../components/ui/MetricCard";
import { PageTitle } from "../../components/ui/PageTitle";
import { Tag } from "../../components/ui/Tag";
import type { LiveSession, Product } from "../../types/merchant";
import { money } from "../../utils/money";

type LiveReportPageProps = {
  liveSessions: LiveSession[];
  products: Product[];
};

export function LiveReportPage({ liveSessions, products }: LiveReportPageProps) {
  const navigate = useNavigate();
  const { id } = useParams();
  const live = liveSessions.find((item) => item.id === id) ?? liveSessions.find((item) => item.status === "已结束") ?? null;
  const [metricPoints, setMetricPoints] = useState<BackendLiveMetricPoint[]>([]);
  const liveProducts = useMemo(() => products.filter((item) => live?.productIds.includes(item.id)), [live, products]);
  const soldProducts = liveProducts.filter((item) => item.status === "已成交");
  const revenue = soldProducts.reduce((sum, item) => sum + item.currentPrice, 0);
  const orders = soldProducts.length;
  const totalBids = liveProducts.reduce((sum, item) => sum + item.bidCount, 0);
  const conversion = liveProducts.length ? `${Math.round((soldProducts.length / liveProducts.length) * 100)}%` : "--";
  const peakOnline = Math.max(live?.peakOnline ?? 0, ...metricPoints.map((point) => point.onlineCount));

  useEffect(() => {
    if (!live?.id) return;
    fetchLiveMetrics(live.id)
      .then(({ points }) => setMetricPoints(points))
      .catch(() => setMetricPoints([]));
  }, [live?.id]);

  if (!live) {
    return (
      <>
        <PageTitle eyebrow="直播管理" title="直播数据" actions={<Button onClick={() => navigate("/live?tab=ended")}>返回已结束直播</Button>} />
        <section className="panel live-report-empty">未找到直播数据</section>
      </>
    );
  }

  return (
    <>
      <PageTitle eyebrow="直播管理" title="直播数据" actions={<Button onClick={() => navigate("/live?tab=ended")}>返回已结束直播</Button>} />
      <div className="live-report-page">
        <section className="panel live-report-hero">
          <div>
            <h2>{live.title}</h2>
            <p>直播间 ID：{live.roomId} · 主播：{live.host} · 时长：{live.durationText}</p>
          </div>
          <div className="live-config-tags">
            {live.tags.map((tag) => <span key={tag}>{tag}</span>)}
          </div>
        </section>

        <div className="metric-grid four">
          <MetricCard icon={<WalletCards size={24} />} title="成交额" value={money(revenue)} sub="单场直播汇总" />
          <MetricCard icon={<Gavel size={24} />} title="成交单数" value={String(orders)} sub="按拍品成交统计" tone="green" />
          <MetricCard icon={<UsersRound size={24} />} title="在线峰值" value={peakOnline.toLocaleString()} sub="直播期间最高在线" tone="orange" />
          <MetricCard icon={<BarChart3 size={24} />} title="竞拍转化率" value={conversion} sub="成交拍品 / 上架拍品" tone="purple" />
        </div>

        <div className="live-report-grid">
          <section className="panel">
            <div className="panel-head">
              <h2>直播人数趋势</h2>
            </div>
            <LivePeopleTrendChart points={metricPoints} fallbackOnline={peakOnline} fallbackBidders={Math.max(live.peakBidders, liveProducts.filter((item) => item.bidCount > 0).length)} />
          </section>
          <section className="panel live-report-insight">
            <div className="panel-head">
              <h2>复盘建议</h2>
            </div>
            <article>
              <b>拍品节奏</b>
              <p>暂无逐分钟成交数据，后续接入直播事件明细后可生成节奏建议。</p>
            </article>
            <article>
              <b>用户承接</b>
              <p>暂无用户来源与订阅数据，后续接入用户画像后可生成承接建议。</p>
            </article>
          </section>
          <section className="panel live-report-products">
            <div className="panel-head">
              <h2>拍品表现</h2>
            </div>
            <div className="live-report-product-list">
              {liveProducts.map((item) => (
                <article key={item.id}>
                  <img src={item.image} alt={item.title} />
                  <div>
                    <strong>{item.title}</strong>
                    <span>起拍价 {money(item.startPrice)} · 成交价 {money(item.currentPrice)} · 加价幅度 {money(item.increment)}</span>
                    <span>累计出价 {item.bidCount} 次 · {item.status === "已成交" && item.leader ? `成交用户 ${item.leader}` : "未成交"}</span>
                  </div>
                  <Tag>{item.status}</Tag>
                </article>
              ))}
            </div>
          </section>
        </div>
      </div>
    </>
  );
}

function LivePeopleTrendChart({ points, fallbackOnline, fallbackBidders }: { points: BackendLiveMetricPoint[]; fallbackOnline: number; fallbackBidders: number }) {
  const normalized = points.length ? points : [
    { time: new Date().toISOString(), onlineCount: fallbackOnline, bidderCount: fallbackBidders }
  ];
  const width = 640;
  const height = 260;
  const padding = { top: 20, right: 24, bottom: 42, left: 46 };
  const maxValue = Math.max(2, ...normalized.flatMap((point) => [point.onlineCount, point.bidderCount]));
  const yAxisValues = Array.from(new Set([maxValue, Math.ceil(maxValue / 2), 0]));
  const x = (index: number) => padding.left + (normalized.length === 1 ? 0.5 : index / (normalized.length - 1)) * (width - padding.left - padding.right);
  const y = (value: number) => padding.top + (1 - value / maxValue) * (height - padding.top - padding.bottom);
  const pathFor = (key: "onlineCount" | "bidderCount") => normalized
    .map((point, index) => `${index === 0 ? "M" : "L"} ${x(index).toFixed(1)} ${y(point[key]).toFixed(1)}`)
    .join(" ");
  const labels = normalized.filter((_, index) => index === 0 || index === normalized.length - 1 || index === Math.floor((normalized.length - 1) / 2));
  const formatTime = (value: string) => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  };

  return (
    <div className="people-trend-chart">
      <div className="people-trend-legend">
        <span className="online">在线人数</span>
        <span className="bidders">参与竞拍人数</span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="在线人数和参与竞拍人数趋势">
        {yAxisValues.map((value) => {
          const lineY = y(value);
          return (
            <g key={value}>
              <line x1={padding.left} y1={lineY} x2={width - padding.right} y2={lineY} />
              <text x={padding.left - 10} y={lineY + 4}>{value}</text>
            </g>
          );
        })}
        <path className="online-line" d={pathFor("onlineCount")} />
        <path className="bidder-line" d={pathFor("bidderCount")} />
        {normalized.map((point, index) => (
          <g key={`${point.time}-${index}`}>
            <circle className="online-point" cx={x(index)} cy={y(point.onlineCount)} r="3.5" />
            <circle className="bidder-point" cx={x(index)} cy={y(point.bidderCount)} r="3.5" />
          </g>
        ))}
        {labels.map((point) => {
          const index = normalized.indexOf(point);
          return <text className="x-label" key={`label-${point.time}-${index}`} x={x(index)} y={height - 14}>{formatTime(point.time)}</text>;
        })}
      </svg>
    </div>
  );
}
