let liveMediaStream: MediaStream | null = null;

export async function getLiveMediaStream() {
  if (liveMediaStream && liveMediaStream.getTracks().some((track) => track.readyState === "live")) {
    return liveMediaStream;
  }

  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("当前浏览器不支持摄像头预览");
  }

  liveMediaStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  return liveMediaStream;
}

export function setLiveCameraEnabled(enabled: boolean) {
  liveMediaStream?.getVideoTracks().forEach((track) => {
    track.enabled = enabled;
  });
}

export function setLiveAudioEnabled(enabled: boolean) {
  liveMediaStream?.getAudioTracks().forEach((track) => {
    track.enabled = enabled;
  });
}

export function stopLiveMediaStream() {
  liveMediaStream?.getTracks().forEach((track) => track.stop());
  liveMediaStream = null;
}
