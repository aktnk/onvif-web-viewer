import axios from 'axios';

// The full URL of the backend server
const API_URL = 'http://localhost:3001/api';

export interface Camera {
  id: number;
  name: string;
  type: 'onvif' | 'rtsp';
  host: string;
  port: number;
  xaddr?: string | null;  // ONVIF only
  stream_path?: string | null;  // RTSP only
  // We don't need user/pass on the frontend
}

export const getCameras = async (): Promise<Camera[]> => {
  const response = await axios.get<Camera[]>(`${API_URL}/cameras`);
  return response.data;
};

export type NewCamera = {
  name: string;
  type: 'onvif' | 'rtsp';
  host: string;
  port: number;
  user?: string;
  pass?: string;
  xaddr?: string;  // ONVIF only
  stream_path?: string;  // RTSP only
};

export const addCamera = async (camera: NewCamera): Promise<Camera> => {
    const response = await axios.post<Camera>(`${API_URL}/cameras`, camera);
    return response.data;
};

export interface DiscoveredDevice {
  address: string;
  port: number;
  hostname: string;
  name: string;
  manufacturer: string;
  xaddr: string | null;
}

export const discoverCameras = async (): Promise<DiscoveredDevice[]> => {
  // Usually a few seconds; the subnet scan fallback can take a minute or two
  const response = await axios.get<{ devices: DiscoveredDevice[] }>(`${API_URL}/cameras/discover`, {
    timeout: 180000 // 3 minutes
  });
  return response.data.devices;
};

export const startStream = async (id: number): Promise<{ streamUrl: string }> => {
  const response = await axios.post<{ streamUrl: string }>(`${API_URL}/cameras/${id}/stream/start`);
  return response.data;
};

export const stopStream = async (id: number): Promise<{ success: boolean }> => {
    const response = await axios.post<{ success: boolean }>(`${API_URL}/cameras/${id}/stream/stop`);
    return response.data;
};

export const startRecording = async (id: number): Promise<{ success: boolean }> => {
  const response = await axios.post(`${API_URL}/cameras/${id}/recording/start`);
  return response.data;
};

export const stopRecording = async (id: number): Promise<{ success: boolean }> => {
  const response = await axios.post(`${API_URL}/cameras/${id}/recording/stop`);
  return response.data;
};

export interface Recording {
  id: number;
  filename: string;
  start_time: string;
  end_time: string;
  camera_name: string;
  thumbnail: string | null;
}

export const getRecordings = async (): Promise<Recording[]> => {
  const response = await axios.get<Recording[]>(`${API_URL}/recordings`);
  return response.data;
};

/** Body of an error response from the backend */
export interface ApiErrorBody {
  error?: string;
  message?: string;
}

/** The backend's error response body, when the error is an HTTP error from axios */
export const getApiErrorBody = (err: unknown): ApiErrorBody | undefined =>
  axios.isAxiosError<ApiErrorBody>(err) ? err.response?.data : undefined;

/** The error's own message (e.g. "Network Error"), if it is an Error */
export const getErrorMessage = (err: unknown): string | undefined =>
  err instanceof Error ? err.message : undefined;

export const deleteCamera = async (id: number): Promise<void> => {
  await axios.delete(`${API_URL}/cameras/${id}`);
};

export interface CameraTimeInfo {
  cameraTime: string; // ISO 8601
  serverTime: string;
}

export const getCameraTime = async (id: number): Promise<CameraTimeInfo> => {
  const response = await axios.get<CameraTimeInfo>(`${API_URL}/cameras/${id}/time`);
  return response.data;
};

export interface TimeSyncResult {
  success: boolean;
  beforeTime: string | null; // ISO 8601, null if it could not be read
  serverTime: string;
  message: string;
}

export const syncCameraTime = async (id: number): Promise<TimeSyncResult> => {
  const response = await axios.post<TimeSyncResult>(`${API_URL}/cameras/${id}/sync-time`);
  return response.data;
};

export const deleteRecording = async (id: number): Promise<void> => {
  await axios.delete(`${API_URL}/recordings/${id}`);
};

export interface PTZCapabilities {
  supported: boolean;
  capabilities: {
    hasPanTilt: boolean;
    hasZoom: boolean;
  } | null;
}

export interface PTZMovement {
  x?: number;
  y?: number;
  zoom?: number;
  timeout?: number;
}

export interface PTZResult {
  success: boolean;
  message: string;
}

export const checkPTZCapabilities = async (id: number): Promise<PTZCapabilities> => {
  const response = await axios.get<PTZCapabilities>(`${API_URL}/cameras/${id}/ptz/capabilities`);
  return response.data;
};

export const movePTZ = async (id: number, movement: PTZMovement): Promise<PTZResult> => {
  const response = await axios.post<PTZResult>(`${API_URL}/cameras/${id}/ptz/move`, movement);
  return response.data;
};

export const stopPTZ = async (id: number): Promise<PTZResult> => {
  const response = await axios.post<PTZResult>(`${API_URL}/cameras/${id}/ptz/stop`, {
    panTilt: true,
    zoom: true
  });
  return response.data;
};

export interface CameraCapabilities {
  streaming: boolean;
  recording: boolean;
  thumbnails: boolean;
  ptz: boolean;
  discovery: boolean;
  timeSync: boolean;
  remoteAccess: boolean;
}

export const getCameraCapabilities = async (id: number): Promise<CameraCapabilities> => {
  const response = await axios.get<CameraCapabilities>(`${API_URL}/cameras/${id}/capabilities`);
  return response.data;
};