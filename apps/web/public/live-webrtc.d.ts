export function createProctorWebRtcReader(options: {
  url: string; audio?: boolean; onTrack?: (event: RTCTrackEvent) => void;
  onError?: (error: unknown) => void; onConnectionState?: (state: RTCPeerConnectionState) => void;
  onReset?: () => void;
}): { close(): void; restart(): void; readonly peer: RTCPeerConnection | null };
export function isProctorWebRtcPlaying(reader: ReturnType<typeof createProctorWebRtcReader> | null, video: HTMLVideoElement | null): boolean;

export type ProctorWebRtcStatus = 'connecting' | 'waiting' | 'playing' | 'stalled' | 'retrying' | 'unsupported';
export function playProctorWebRtcVideo(options: {
  url: string;
  video: HTMLVideoElement;
  audio?: boolean;
  onStatus?: (status: ProctorWebRtcStatus) => void;
  onAudioBlocked?: (blocked: boolean) => void;
}): { setAudible(enabled: boolean): void; close(): void };
