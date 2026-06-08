import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import {
  Clock3,
  Mic,
  MicOff,
  MessageCircle,
  MonitorPlay,
  PackageOpen,
  Plus,
  Play,
  Send,
  Smile,
  Trash2,
  Trophy,
  Video,
  VideoOff,
  UsersRound,
  Wifi
} from "lucide-react";
import { Button } from "../../components/ui/Button";
import { Pagination } from "../../components/ui/Pagination";
import { Tag } from "../../components/ui/Tag";
import type { BidRecord, CommentRecord, LiveSession, ModalName, Notice, Product } from "../../types/merchant";
import { getLiveMediaStream, setLiveAudioEnabled, setLiveCameraEnabled, stopLiveMediaStream } from "../../utils/liveMedia";
import {
  ensureLiveWebrtcPublish,
  getLiveWebrtcPublishSnapshot,
  subscribeLiveWebrtcPublish,
  stopLiveWebrtcPublish,
  type LiveWebrtcPublishSnapshot
} from "../../utils/liveWebrtcPublisher";
import { money } from "../../utils/money";

const consoleQueuePageSize = 5;

type LiveConsolePageProps = {
  products: Product[];
  liveSessions: LiveSession[];
  activeLive: LiveSession | null;
  currentLive: LiveSession | null;
  activeAuctionProduct: Product | null;
  currentExplainProduct: Product | null;
  bidRecords: BidRecord[];
  comments: CommentRecord[];
  startLive: (liveId?: string, onStarted?: () => void) => boolean;
  endLive: (liveId?: string) => boolean;
  selectProductForLive: (id: string) => boolean;
  startAuction: (id: string) => boolean;
  finishAuction: (id: string) => void;
  cancelAuction: (id: string) => void;
  extendAuction: (id: string, seconds: number) => void;
  sendComment: (text: string) => boolean;
  openModal: (modal: ModalName, product?: Product) => void;
  removeProductFromLive: (productId: string, liveId?: string) => void;
  pendingAction?: string | null;
  onNotice: (text: string, tone?: Notice["tone"]) => void;
};

export function LiveConsolePage({
  products,
  liveSessions,
  activeLive,
  currentLive,
  activeAuctionProduct,
  currentExplainProduct,
  bidRecords,
  comments,
  startLive,
  endLive,
  selectProductForLive,
  startAuction,
  finishAuction,
  cancelAuction,
  extendAuction,
  sendComment,
  openModal,
  removeProductFromLive,
  pendingAction,
  onNotice
}: LiveConsolePageProps) {
  const navigate = useNavigate();
  const [extendValue, setExtendValue] = useState("30");
  const [commentText, setCommentText] = useState("");
  const [queuePage, setQueuePage] = useState(1);
  const [cameraEnabled, setCameraEnabled] = useState(true);
  const [audioEnabled, setAudioEnabled] = useState(true);
  const [mediaReady, setMediaReady] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [publishSnapshot, setPublishSnapshot] = useState<LiveWebrtcPublishSnapshot>(() => getLiveWebrtcPublishSnapshot());
  const [publishError, setPublishError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const live = activeLive ?? currentLive;
  const scheduledLives = useMemo(() => {
    return liveSessions.filter((item) => item.status === "待开播");
  }, [liveSessions]);
  const liveProducts = useMemo(() => {
    const ids = live?.productIds ?? [];
    return ids.map((id) => products.find((item) => item.id === id)).filter(Boolean) as Product[];
  }, [live?.productIds, products]);
  const queueProducts = useMemo(() => {
    const order: Record<string, number> = {
      竞拍中: 0,
      待开拍: 1,
      讲解中: 2,
      即将开拍: 3
    };

    return liveProducts
      .filter((product) => product.status === "竞拍中" || product.status === "待开拍" || product.status === "讲解中" || product.status === "即将开拍")
      .sort((a, b) => {
        const activeA = activeLive?.activeAuctionProductId === a.id ? -1 : 0;
        const activeB = activeLive?.activeAuctionProductId === b.id ? -1 : 0;
        if (activeA !== activeB) return activeA - activeB;
        return (order[a.status] ?? 99) - (order[b.status] ?? 99);
      });
  }, [activeLive?.activeAuctionProductId, liveProducts]);
  const current = activeAuctionProduct ?? currentExplainProduct ?? null;
  const pagedQueueProducts = queueProducts.slice((queuePage - 1) * consoleQueuePageSize, queuePage * consoleQueuePageSize);
  const isRunning = Boolean(activeLive);
  const isPaused = activeLive?.status === "等待恢复";
  const isAuctionRunning = Boolean(activeAuctionProduct);
  const startDisabledReason = !isRunning ? "请先开始直播" : !current ? "没有可竞拍的当前拍品" : isAuctionRunning ? "当前拍品正在竞拍中" : "";
  const bids = bidRecords.filter((item) => item.productId === current?.id).slice(0, 5);
  const leaders = [...bids].sort((a, b) => b.amount - a.amount).slice(0, 3);
  const visibleComments = isRunning ? comments.slice(-5).reverse() : [];
  const pending = Boolean(pendingAction);
  const publishStatusText = !isRunning
    ? "未开播"
    : publishSnapshot.state === "connected"
      ? "已推流"
      : publishSnapshot.state === "connecting"
        ? "推流连接中"
        : publishSnapshot.state === "failed"
          ? "推流失败"
          : "等待推流";

  useEffect(() => {
    if (activeLive?.id) {
      setCameraEnabled(true);
      setAudioEnabled(true);
    }
  }, [activeLive?.id]);

  useEffect(() => {
    return subscribeLiveWebrtcPublish((snapshot) => {
      setPublishSnapshot(snapshot);
      if (snapshot.state === "connected" || snapshot.state === "idle") {
        setPublishError(null);
      }
      if (snapshot.state === "failed") {
        setPublishError(snapshot.message ?? "WebRTC 推流失败");
      }
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | undefined;

    if (!isRunning) {
      stopLiveWebrtcPublish();
      stopLiveMediaStream();
      setMediaReady(false);
      setPublishError(null);
      return;
    }

    getLiveMediaStream()
      .then((stream) => {
        if (cancelled) return;
        setLiveCameraEnabled(cameraEnabled);
        setLiveAudioEnabled(audioEnabled);
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
        setMediaReady(true);
        setMediaError(null);
        if (!activeLive?.streamKey) {
          setPublishError("直播流信息未生成，请刷新后重试");
          return;
        }

        const publish = () => {
          ensureLiveWebrtcPublish(stream, activeLive.streamKey!)
            .catch((error) => {
              if (!cancelled) {
                setPublishError(error instanceof Error ? error.message : "WebRTC 推流失败");
              }
            });
        };

        publish();
        retryTimer = window.setInterval(() => {
          const snapshot = getLiveWebrtcPublishSnapshot();
          if (snapshot.streamKey === activeLive.streamKey && snapshot.state === "failed") {
            publish();
          }
        }, 35000);
      })
      .catch(() => {
        if (!cancelled) {
          setMediaReady(false);
          setMediaError("无法访问摄像头或麦克风，请检查浏览器权限");
        }
      });

    return () => {
      cancelled = true;
      if (retryTimer) window.clearInterval(retryTimer);
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    };
  }, [activeLive?.id, activeLive?.streamKey, isRunning]);

  useEffect(() => {
    setLiveCameraEnabled(cameraEnabled);
  }, [cameraEnabled, mediaReady]);

  useEffect(() => {
    setLiveAudioEnabled(audioEnabled);
  }, [audioEnabled, mediaReady]);

  if (!isRunning) {
    if (scheduledLives.length) {
      return (
        <div className="console-page empty">
          <section className="panel console-scheduled-panel">
            <div className="panel-head">
              <h2>待开播直播</h2>
              <button onClick={() => navigate("/live/new")}>创建直播</button>
            </div>
            <div className="table-scroll console-scheduled-scroll">
              <table className="live-list-table">
                <thead>
                  <tr>
                    <th>直播标题</th>
                    <th>计划开播时间</th>
                    <th>关联拍品数</th>
                    <th>拍品准备</th>
                    <th>直播配置</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {scheduledLives.map((item) => {
                    const liveProduct = products.find((product) => item.currentProductId === product.id)
                      ?? products.find((product) => item.productIds.includes(product.id));
                    return (
                      <tr key={item.id}>
                        <td>
                          <strong className="live-title-text">{item.title}</strong>
                          <small>直播间ID：{item.roomId}</small>
                        </td>
                        <td>{item.scheduledAt}</td>
                        <td>{item.productIds.length}</td>
                        <td>
                          <div className="live-product-cell">
                            {item.productIds.length ? (
                              <>
                                <div className="live-product-stack">
                                  {products
                                    .filter((product) => item.productIds.includes(product.id))
                                    .slice(0, 3)
                                    .map((product) => (
                                      <img key={product.id} src={product.image} alt={product.title} />
                                    ))}
                                </div>
                                <p className="live-product-summary">
                                  <strong>{item.productIds.length} 件拍品已配置</strong>
                                  <b>首拍：{liveProduct?.title ?? "暂无可展示拍品"}</b>
                                </p>
                              </>
                            ) : (
                              <>
                                <span className="live-product-placeholder">
                                  <PackageOpen size={18} />
                                </span>
                                <p className="live-product-summary">
                                  <strong>暂无拍品</strong>
                                  <b>请进入编辑页添加</b>
                                </p>
                              </>
                            )}
                          </div>
                        </td>
                        <td>
                          <div className="live-config-tags">
                            <span>{item.streamStatus}</span>
                            <span>{item.networkStatus}</span>
                          </div>
                        </td>
                        <td>
                          <div className="live-row-actions">
                            <Button disabled={pending} onClick={() => startLive(item.id)}>{pendingAction === `start-live:${item.id}` ? "开始中..." : "开始直播"}</Button>
                            <Button onClick={() => navigate(`/live/${item.id}/edit?from=scheduled`)}>编辑</Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      );
    }

    return (
      <div className="console-page empty">
        <section className="console-create-live-empty">
          <Button tone="primary" onClick={() => navigate("/live/new")}>
            <Plus size={18} /> 创建直播
          </Button>
        </section>
      </div>
    );
  }

  return (
    <div className={isRunning ? "console-page live" : "console-page empty"}>
      <div className="console-layout">
        <section className="panel console-phone-panel">
          <div className="console-live-meta" aria-label="直播画面状态">
            <span><Wifi size={14} /> 网络状态：<b>{isRunning ? activeLive?.networkStatus : "空闲"}</b></span>
            <span><UsersRound size={14} /> 在线人数：<b>{isRunning ? activeLive?.onlineCount.toLocaleString() : "0"}</b></span>
            <span><MonitorPlay size={14} /> 推流状态：<b>{publishStatusText}</b></span>
          </div>
          <div className={isRunning ? "console-phone live" : "console-phone"}>
            {isRunning ? (
              <>
                <video ref={videoRef} className="console-camera-preview" autoPlay muted playsInline />
                {(!mediaReady || mediaError) && (
                  <div className="phone-empty camera-preview-empty">
                    <MonitorPlay size={42} />
                    <strong>{mediaError ? "摄像头未连接" : "正在打开摄像头"}</strong>
                    <p>{mediaError ?? "请在浏览器权限提示中允许摄像头和麦克风"}</p>
                  </div>
                )}
                {!cameraEnabled && (
                  <div className="camera-disabled-overlay">
                    <VideoOff size={44} />
                    <strong>摄像头已关闭</strong>
                  </div>
                )}
                <div className="device-control-row">
                  <button className={cameraEnabled ? "" : "off"} type="button" aria-label={cameraEnabled ? "关闭摄像头" : "打开摄像头"} onClick={() => setCameraEnabled((value) => !value)}>
                    {cameraEnabled ? <Video size={22} /> : <VideoOff size={22} />}
                  </button>
                  <button className={audioEnabled ? "" : "off"} type="button" aria-label={audioEnabled ? "关闭麦克风" : "打开麦克风"} onClick={() => setAudioEnabled((value) => !value)}>
                    {audioEnabled ? <Mic size={22} /> : <MicOff size={22} />}
                  </button>
                </div>
                {publishError && <div className="camera-publish-error">{publishError}</div>}
              </>
            ) : (
              <div className="phone-empty">
                <MonitorPlay size={42} />
                <strong>直播画面</strong>
                <p>开始直播后显示竖屏直播画面</p>
              </div>
            )}
          </div>
        </section>

        <main className="console-main-stack">
          <section className="panel console-auction-panel">
            <h2>当前拍卖商品</h2>
            {isRunning && current ? (
              <div className="console-current-auction">
                <img src={current.image} alt={current.title} />
                <div>
                  <Tag>{isAuctionRunning ? "竞拍中" : isPaused ? "等待恢复" : "待开拍"}</Tag>
                  <h3>{current.title}</h3>
                  <p>{current.description || "商家暂未填写商品描述"}</p>
                  <div className="console-product-tags">
                    <span>{current.category}</span>
                    <span>加价 {money(current.increment)}</span>
                    <span>封顶 {money(current.capPrice)}</span>
                  </div>
                  <strong>{money(current.currentPrice)}</strong>
                </div>
              </div>
            ) : (
              <ConsoleEmpty icon={<PackageOpen size={72} />} title="当前拍卖商品：无" description={isRunning ? "拍品队列中没有可继续竞拍的商品" : "请先添加拍品并开始直播"} />
            )}
            <div className="console-auction-metrics">
              <span>当前价格 <b>{current && isRunning ? money(current.currentPrice) : "--"}</b></span>
              <span>领先出价者 <b>{current && isRunning ? current.leader ?? "--" : "--"}</b></span>
              <span>出价次数 <b>{current && isRunning ? current.bidCount : 0}</b></span>
              <span>倒计时 <b>{isAuctionRunning && current ? current.remaining : "--"}</b></span>
            </div>
            <div className="console-action-row">
              <Button tone={isRunning ? "danger" : "primary"} disabled={pending} onClick={() => (isRunning && activeLive ? endLive(activeLive.id) : startLive(live?.id))}>
                <Play size={16} /> {pendingAction?.startsWith("end-live:") ? "结束中..." : pendingAction?.startsWith("start-live:") ? "开始中..." : isRunning ? "结束直播" : "开始直播"}
              </Button>
              <Button disabled={pending || Boolean(startDisabledReason)} onClick={() => current && startAuction(current.id)}>{current && pendingAction === `start-auction:${current.id}` ? "开始中..." : "开始竞拍"}</Button>
              {startDisabledReason && <span className="action-hint">{startDisabledReason}</span>}
              <Button disabled={pending || !activeAuctionProduct} onClick={() => activeAuctionProduct && extendAuction(activeAuctionProduct.id, Number(extendValue))}>{pendingAction?.startsWith("extend-auction:") ? "延长中..." : "延长时间"}</Button>
              <select value={extendValue} onChange={(event) => setExtendValue(event.target.value)} aria-label="延长时间">
                <option value="10">10 秒</option>
                <option value="20">20 秒</option>
                <option value="30">30 秒</option>
              </select>
              <Button disabled={pending || !activeAuctionProduct} onClick={() => activeAuctionProduct && cancelAuction(activeAuctionProduct.id)}>{pendingAction?.startsWith("cancel-auction:") ? "取消中..." : "取消竞拍"}</Button>
              <Button disabled={pending || !activeAuctionProduct} onClick={() => activeAuctionProduct && finishAuction(activeAuctionProduct.id)}>{pendingAction?.startsWith("finish-auction:") ? "结束中..." : "结束本轮"}</Button>
            </div>
          </section>

          <section className="panel console-queue-panel">
            <div className="panel-head">
              <h2>拍品队列</h2>
              <button onClick={() => openModal("addProduct")}>添加拍品到队列</button>
            </div>
            {queueProducts.length ? (
              <div className="auction-queue">
                {pagedQueueProducts.map((product, index) => {
                  const disabledReason = isAuctionRunning ? "竞拍中不可切换" : product.status === "已成交" || product.status === "流拍" || product.status === "已取消" ? "已结束不可选择" : "";
                  const isActiveAuctionProduct = activeLive?.activeAuctionProductId === product.id;
                  const removeDisabledReason = isActiveAuctionProduct ? "正在拍卖的商品不能移除" : "";
                  return (
                    <div
                      key={product.id}
                      className={`auction-queue-card ${activeLive?.currentProductId === product.id || isActiveAuctionProduct ? "active" : ""}`}
                    >
                      <button
                        className="auction-queue-select"
                        disabled={Boolean(disabledReason)}
                        title={disabledReason || "设为当前拍品"}
                        onClick={() => selectProductForLive(product.id)}
                      >
                        <span>{(queuePage - 1) * consoleQueuePageSize + index + 1}</span>
                        <img src={product.image} alt={product.title} />
                        <strong>{product.title}</strong>
                        <em>{disabledReason || (product.status === "竞拍中" ? "正在拍卖" : product.status)}</em>
                      </button>
                      <button
                        className="queue-remove-button"
                        disabled={Boolean(removeDisabledReason)}
                        title={removeDisabledReason || "从队列移除"}
                        onClick={() => {
                          if (!activeLive) return;
                          if (removeDisabledReason) {
                            onNotice(removeDisabledReason, "warning");
                            return;
                          }
                          removeProductFromLive(product.id, activeLive.id);
                        }}
                      >
                        <Trash2 size={16} />
                        移除
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <ConsoleEmpty icon={<PackageOpen size={48} />} title="暂无拍品" description="还没有添加拍品到本场直播中" />
            )}
            {queueProducts.length > consoleQueuePageSize && (
              <Pagination page={queuePage} pageSize={consoleQueuePageSize} total={queueProducts.length} onPageChange={setQueuePage} label="件" />
            )}
          </section>
        </main>

        <aside className="console-side-stack">
          <section className="panel console-list-card">
            <h2>实时出价记录</h2>
            {isRunning && bids.length ? bids.map((bid) => (
              <div className="bid-row" key={bid.id}>
                <span>{bid.time}</span>
                <strong>{bid.user}</strong>
                <Tag>{bid.status}</Tag>
                <b>{money(bid.amount)}</b>
              </div>
            )) : <ConsoleEmpty icon={<Clock3 size={38} />} title={isRunning ? "暂无出价记录" : "直播开始后显示"} />}
          </section>

          <section className="panel console-list-card">
            <h2>排行榜 TOP3</h2>
            {isRunning && leaders.length ? leaders.map((bid, index) => (
              <div className="leader-row" key={bid.id}>
                <span className="rank">{index + 1}</span>
                <strong>{bid.user}</strong>
                <b>{money(bid.amount)}</b>
              </div>
            )) : <ConsoleEmpty icon={<Trophy size={38} />} title="直播开始后显示" />}
          </section>

          <section className="panel console-comments">
            <div className="panel-head">
              <h2>评论区</h2>
              {isRunning && <button onClick={() => openModal("comment")}>全部</button>}
            </div>
            {visibleComments.length ? (
              <div className="comment-stream">
                {visibleComments.map((comment) => (
                  <div key={comment.id} className={comment.tone === "system" ? "comment-item system" : "comment-item"}>
                    <strong>{comment.user}</strong>
                    <p>{comment.text}</p>
                  </div>
                ))}
              </div>
            ) : (
              <ConsoleEmpty icon={<MessageCircle size={38} />} title={isRunning ? "暂无评论" : "直播开始后，评论将显示在这里"} />
            )}
            <div className="comment-input">
              <input value={commentText} onChange={(event) => setCommentText(event.target.value)} placeholder="说点什么..." disabled={!isRunning} />
              <Smile size={18} />
              <button disabled={!isRunning} onClick={() => { if (sendComment(commentText)) setCommentText(""); }}>
                <Send size={16} /> 发送
              </button>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

function ConsoleEmpty({ icon, title, description }: { icon: ReactNode; title: string; description?: string }) {
  return (
    <div className="console-empty-block">
      {icon}
      <strong>{title}</strong>
      {description && <p>{description}</p>}
    </div>
  );
}
