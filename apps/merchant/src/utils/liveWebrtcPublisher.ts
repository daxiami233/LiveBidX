export type LiveWebrtcPublishState = "idle" | "connecting" | "connected" | "failed";

export type LiveWebrtcPublishSnapshot = {
  state: LiveWebrtcPublishState;
  streamKey?: string;
  message?: string;
};

type PublishListener = (snapshot: LiveWebrtcPublishSnapshot) => void;

let peerConnection: RTCPeerConnection | null = null;
let abortController: AbortController | null = null;
let currentSnapshot: LiveWebrtcPublishSnapshot = { state: "idle" };
const listeners = new Set<PublishListener>();

function emit(snapshot: LiveWebrtcPublishSnapshot) {
  currentSnapshot = snapshot;
  listeners.forEach((listener) => listener(snapshot));
}

function publishUrl(streamKey: string, path: string) {
  const url = new URL(path, window.location.origin);
  url.searchParams.set("app", "live");
  url.searchParams.set("stream", streamKey);
  return url.toString();
}

function streamUrl(streamKey: string) {
  return `webrtc://${window.location.host}/live/${streamKey}`;
}

function waitForIceGatheringComplete(connection: RTCPeerConnection, timeoutMs = 4500) {
  if (connection.iceGatheringState === "complete") return Promise.resolve();

  return new Promise<void>((resolve) => {
    const timeout = window.setTimeout(done, timeoutMs);

    function done() {
      window.clearTimeout(timeout);
      connection.removeEventListener("icegatheringstatechange", onStateChange);
      resolve();
    }

    function onStateChange() {
      if (connection.iceGatheringState === "complete") done();
    }

    connection.addEventListener("icegatheringstatechange", onStateChange);
  });
}

function preferH264(transceiver: RTCRtpTransceiver) {
  const capabilities = RTCRtpSender.getCapabilities?.("video");
  const codecs = capabilities?.codecs ?? [];
  const h264 = codecs.filter((codec) => codec.mimeType.toLowerCase() === "video/h264");
  if (!h264.length || !transceiver.setCodecPreferences) return;
  transceiver.setCodecPreferences(h264);
}

async function signalWhip(streamKey: string, sdp: string, signal: AbortSignal) {
  const response = await fetch(publishUrl(streamKey, "/rtc/v1/whip/"), {
    method: "POST",
    headers: { "Content-Type": "application/sdp" },
    body: sdp,
    signal
  });

  if (!response.ok) {
    throw new Error(`WHIP 推流失败：${response.status}`);
  }

  return response.text();
}

async function signalLegacyPublish(streamKey: string, sdp: string, signal: AbortSignal) {
  const api = publishUrl(streamKey, "/rtc/v1/publish/");
  const response = await fetch(api, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api,
      streamurl: streamUrl(streamKey),
      sdp,
      tid: String(Date.now()),
      clientip: null
    }),
    signal
  });

  if (!response.ok) {
    throw new Error(`WebRTC 推流失败：${response.status}`);
  }

  const payload = await response.json() as { code?: number; sdp?: string; msg?: string };
  if (payload.code && payload.code !== 0) {
    throw new Error(payload.msg || "WebRTC 推流失败");
  }
  if (!payload.sdp) {
    throw new Error("WebRTC 推流没有返回 SDP");
  }
  return payload.sdp;
}

function closePeerConnection() {
  abortController?.abort();
  abortController = null;
  peerConnection?.close();
  peerConnection = null;
}

export function getLiveWebrtcPublishSnapshot() {
  return currentSnapshot;
}

export function subscribeLiveWebrtcPublish(listener: PublishListener) {
  listeners.add(listener);
  listener(currentSnapshot);
  return () => {
    listeners.delete(listener);
  };
}

export async function ensureLiveWebrtcPublish(stream: MediaStream, streamKey: string) {
  if (peerConnection && currentSnapshot.streamKey === streamKey && currentSnapshot.state !== "failed") {
    return;
  }

  closePeerConnection();
  const videoTrack = stream.getVideoTracks().find((track) => track.readyState === "live");
  const audioTrack = stream.getAudioTracks().find((track) => track.readyState === "live");

  if (!videoTrack) {
    throw new Error("没有可用的摄像头视频轨道");
  }

  const connection = new RTCPeerConnection({
    bundlePolicy: "max-bundle",
    rtcpMuxPolicy: "require"
  });
  const controller = new AbortController();
  peerConnection = connection;
  abortController = controller;
  emit({ state: "connecting", streamKey });

  connection.addEventListener("connectionstatechange", () => {
    if (currentSnapshot.streamKey !== streamKey) return;
    if (connection.connectionState === "connected") {
      emit({ state: "connected", streamKey });
    }
    if (connection.connectionState === "failed" || connection.connectionState === "disconnected") {
      emit({ state: "failed", streamKey, message: "WebRTC 媒体连接未打通，请确认服务器安全组已放行 TCP/UDP 8000" });
    }
  });

  try {
    const videoTransceiver = connection.addTransceiver(videoTrack, {
      direction: "sendonly",
      streams: [stream]
    });
    preferH264(videoTransceiver);

    if (audioTrack) {
      connection.addTransceiver(audioTrack, {
        direction: "sendonly",
        streams: [stream]
      });
    }

    const offer = await connection.createOffer();
    await connection.setLocalDescription(offer);
    await waitForIceGatheringComplete(connection);

    const localSdp = connection.localDescription?.sdp;
    if (!localSdp) {
      throw new Error("浏览器没有生成本地 SDP");
    }

    let answerSdp: string;
    try {
      answerSdp = await signalWhip(streamKey, localSdp, controller.signal);
    } catch {
      answerSdp = await signalLegacyPublish(streamKey, localSdp, controller.signal);
    }

    await connection.setRemoteDescription({ type: "answer", sdp: answerSdp });
    if (connection.connectionState === "connected") {
      emit({ state: "connected", streamKey });
    }
  } catch (error) {
    if (controller.signal.aborted) return;
    closePeerConnection();
    emit({
      state: "failed",
      streamKey,
      message: error instanceof Error ? error.message : "WebRTC 推流失败"
    });
    throw error;
  }
}

export function stopLiveWebrtcPublish() {
  closePeerConnection();
  emit({ state: "idle" });
}
