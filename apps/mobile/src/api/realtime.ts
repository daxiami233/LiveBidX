import { io } from "socket.io-client";
import { getMobileDeviceId } from "./client";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? `${window.location.protocol}//${window.location.hostname}:3000/api`;
const REALTIME_URL = import.meta.env.VITE_REALTIME_URL ?? API_BASE_URL.replace(/\/api\/?$/, "");

export function createMobileSocket(token: string) {
  return io(REALTIME_URL, {
    auth: { token, deviceId: getMobileDeviceId() },
    autoConnect: false,
    transports: ["websocket", "polling"],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 800,
    reconnectionDelayMax: 5000
  });
}
