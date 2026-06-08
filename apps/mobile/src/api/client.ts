export type AuthUser = {
  id: string;
  nickname: string;
  email: string;
  role: "CUSTOMER" | "HOST";
  createdAt: string;
};

export type AuthResponse = {
  user: AuthUser;
  token: string;
};

export type MobileProduct = {
  id: string;
  name: string;
  lotNo: string;
  description?: string;
  imageUrl?: string;
  imageTone: string;
  startPrice: number;
  currentPrice: number;
  nextPrice: number;
  increment: number;
  capPrice: number;
  countdown: string;
  auctionEndTime?: string | null;
  auctionStatus?: "PENDING" | "RUNNING" | "ENDED" | "CANCELLED" | null;
  leader: string;
};

export type MobileLiveRoom = {
  id: string;
  title: string;
  merchant: string;
  hostId: string;
  status: "live" | "upcoming";
  liveState?: "SCHEDULED" | "LIVE" | "PAUSED" | "ENDED";
  coverTone: string;
  viewers: string;
  heatRank: string;
  soldCount: number;
  startsAt: string;
  playUrl?: string | null;
  streamMode?: "SRS" | "MOCK";
  mockVideoUrl?: string | null;
  streamStatus?: string | null;
  currentProduct: MobileProduct | null;
  auctionId?: string | null;
  isFollowed?: boolean;
  isReminded?: boolean;
  tags?: string[];
};

export type MobileLiveHallResponse = {
  rooms: MobileLiveRoom[];
  featuredTags: string[];
};

export type MobileOrder = {
  id: string;
  status: "待支付" | "待发货" | "已发货" | "已完成" | "已取消";
  liveTitle: string;
  product: MobileProduct;
  goodsAmount: number;
  shippingFee: number;
  paidAmount: number;
  deadline?: string;
  address?: Address;
  logistics?: {
    company: string;
    trackingNo: string;
    steps: Array<{ time: string; text: string }>;
  };
};

export type BidHistoryItem = {
  id: string;
  status: "全部" | "竞拍中" | "已拍中" | "未拍中" | "已取消";
  product: MobileProduct;
  myBid: number;
  bidCount: number;
};

export type RankingRow = {
  rank: number;
  user: string;
  price: number;
  count: number;
  status: string;
  mine?: boolean;
};

export type Address = {
  id: string;
  name: string;
  phone: string;
  detail: string;
  isDefault: boolean;
};

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? `${window.location.protocol}//${window.location.hostname}:3000/api`;
const API_ASSET_BASE_URL = API_BASE_URL.replace(/\/api\/?$/, "");
const DEVICE_ID_KEY = "livebidx.mobile.device.id";
const REQUEST_TIMEOUT_MS = 15_000;

export function resolveImageUrl(imageUrl?: string | null) {
  const value = imageUrl?.trim();
  if (!value || value.startsWith("data:") || value.startsWith("blob:") || /^https?:\/\//i.test(value)) return value ?? "";

  try {
    return new URL(value, `${API_ASSET_BASE_URL}/`).toString();
  } catch {
    return value;
  }
}

function createDeviceId() {
  const browserCrypto = window.crypto;
  if (typeof browserCrypto?.randomUUID === "function") {
    return browserCrypto.randomUUID();
  }

  if (typeof browserCrypto?.getRandomValues === "function") {
    const bytes = browserCrypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
    return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}`;
  }

  return `device-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function getMobileDeviceId() {
  const existing = localStorage.getItem(DEVICE_ID_KEY);
  if (existing) return existing;
  const generated = createDeviceId();
  localStorage.setItem(DEVICE_ID_KEY, generated);
  return generated;
}

async function request<T>(path: string, init: RequestInit = {}, token?: string) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;

  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      signal: init.signal ?? controller.signal,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "x-device-id": getMobileDeviceId(),
        ...init.headers
      }
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("请求超时，请检查网络后重试");
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof data.message === "string" ? data.message : "请求失败");
  }

  return data as T;
}

export function checkHealth() {
  return request<{ status: string; service: string }>("/health");
}

export function login(email: string, password: string) {
  return request<AuthResponse>("/auth/login/customer", {
    method: "POST",
    body: JSON.stringify({ email, password })
  });
}

export function register(nickname: string, email: string, password: string, code: string) {
  return request<AuthResponse>("/auth/register/customer", {
    method: "POST",
    body: JSON.stringify({ nickname, email, password, code })
  });
}

export function sendVerificationCode(email: string, purpose: "REGISTER" | "RESET_PASSWORD") {
  return request<{ message: string }>("/auth/verification-code", {
    method: "POST",
    body: JSON.stringify({ email, purpose })
  });
}

export function resetPassword(email: string, code: string, password: string) {
  return request<{ message: string }>("/auth/reset-password", {
    method: "POST",
    body: JSON.stringify({ email, code, password })
  });
}

export function fetchCurrentUser(token: string) {
  return request<{ user: AuthUser }>("/auth/me", {}, token);
}

export function fetchMobileLiveRooms(token: string, params?: { tab?: string; tag?: string }) {
  const query = new URLSearchParams();
  if (params?.tab) query.set("tab", params.tab);
  if (params?.tag) query.set("tag", params.tag);
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return request<MobileLiveHallResponse>(`/mobile/live-rooms${suffix}`, {}, token);
}

export function fetchMobileLiveRoom(id: string, token: string) {
  return request<{ room: MobileLiveRoom; queue: MobileProduct[]; ranking: RankingRow[]; auction: { id: string } | null }>(`/mobile/live-rooms/${id}`, {}, token);
}

export function fetchMobileOrders(token: string) {
  return request<{ orders: MobileOrder[] }>("/mobile/orders", {}, token);
}

export function fetchMobileOrder(id: string, token: string) {
  return request<{ order: MobileOrder }>(`/mobile/orders/${id}`, {}, token);
}

export function payMobileOrder(id: string, token: string) {
  return request<{ order: MobileOrder; message: string }>(`/mobile/orders/${id}/pay`, { method: "POST" }, token);
}

export function updateMobileOrderAddress(orderId: string, addressId: string, token: string) {
  return request<{ order: MobileOrder; message: string }>(`/mobile/orders/${orderId}/address`, {
    method: "POST",
    body: JSON.stringify({ addressId })
  }, token);
}

export function completeMobileOrder(id: string, token: string) {
  return request<{ order: MobileOrder; message: string }>(`/mobile/orders/${id}/complete`, { method: "POST" }, token);
}

export function cancelMobileOrder(id: string, token: string) {
  return request<{ order: MobileOrder; message: string }>(`/mobile/orders/${id}/cancel`, { method: "POST" }, token);
}

export function fetchBidHistory(token: string) {
  return request<{ items: BidHistoryItem[] }>("/mobile/bid-history", {}, token);
}

export function fetchAddresses(token: string) {
  return request<{ addresses: Address[] }>("/mobile/addresses", {}, token);
}

export function createAddress(payload: Pick<Address, "name" | "phone" | "detail">, token: string) {
  return request<{ address: Address }>("/mobile/addresses", {
    method: "POST",
    body: JSON.stringify(payload)
  }, token);
}

export function updateAddress(id: string, payload: Pick<Address, "name" | "phone" | "detail">, token: string) {
  return request<{ address: Address }>(`/mobile/addresses/${id}`, {
    method: "PATCH",
    body: JSON.stringify(payload)
  }, token);
}

export function setDefaultAddress(id: string, token: string) {
  return request<{ addresses: Address[] }>(`/mobile/addresses/${id}/default`, { method: "POST" }, token);
}

export function fetchFollows(token: string) {
  return request<{ follows: Array<{ host: { id: string; nickname: string; email: string; createdAt: string }; createdAt: string }> }>("/mobile/follows", {}, token);
}

export function fetchFollowingHosts(token: string) {
  return request<{
    follows: Array<{
      host: { id: string; nickname: string; email: string; createdAt: string };
      createdAt: string;
      live: MobileLiveRoom | null;
    }>;
  }>("/mobile/following-hosts", {}, token);
}

export function followHost(hostId: string, token: string) {
  return request<{ message: string }>(`/mobile/follows/${hostId}`, { method: "POST" }, token);
}

export function unfollowHost(hostId: string, token: string) {
  return request<{ message: string }>(`/mobile/follows/${hostId}`, { method: "DELETE" }, token);
}

export function fetchLiveReminders(token: string) {
  return request<{ reminders: Array<{ liveSessionId: string; createdAt: string }> }>("/mobile/reminders", {}, token);
}

export function remindLive(liveSessionId: string, token: string) {
  return request<{ message: string; liveSessionId: string }>(`/mobile/reminders/${liveSessionId}`, { method: "POST" }, token);
}

export function unremindLive(liveSessionId: string, token: string) {
  return request<{ message: string }>(`/mobile/reminders/${liveSessionId}`, { method: "DELETE" }, token);
}

export async function streamSupportMessage(
  message: string,
  token: string,
  onDelta: (text: string) => void,
  onToolCall?: (name: string) => void,
  signal?: AbortSignal
) {
  const response = await fetch(`${API_BASE_URL}/support/chat`, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "x-device-id": getMobileDeviceId()
    },
    body: JSON.stringify({ message })
  });

  if (!response.ok || !response.body) {
    const data = await response.json().catch(() => ({}));
    throw new Error(typeof data.message === "string" ? data.message : "客服助手暂时不可用");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handleEvent = (block: string) => {
    const event = block.match(/^event:\s*(.+)$/m)?.[1]?.trim();
    const rawData = block.match(/^data:\s*(.+)$/m)?.[1]?.trim();
    if (event === "done") return true;
    if (!rawData) return false;
    const data = JSON.parse(rawData);
    if (event === "delta") onDelta(String(data.text ?? ""));
    if (event === "tool_call") onToolCall?.(String(data.name ?? "客服工具"));
    return false;
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      if (buffer.trim()) handleEvent(buffer);
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      if (handleEvent(block)) {
        await reader.cancel().catch(() => undefined);
        return;
      }
    }
  }
}
