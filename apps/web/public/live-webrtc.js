const root = typeof window !== 'undefined' ? window : globalThis;
export function isProctorWebRtcPlaying(reader, video) {
  return reader?.peer?.connectionState === 'connected' && video?.readyState >= 2
    && video.videoWidth > 2 && video.videoHeight > 2
    && video.srcObject?.getVideoTracks().some(track => track.readyState === 'live');
}
  // Shared by the authenticated monitor and API-key viewers. WHEP signaling
  // stays on the backend; both viewers receive the original WebRTC media.
export function createProctorWebRtcReader(options) {
    const target = new URL(options.url, root.location.href);
    let closed = false, generation = 0, peer = null, resource = '', abort = null;
    let retryTimer = 0, connectTimer = 0, disconnectTimer = 0, trickleTimer = 0, failures = 0;
    function release() {
      generation++;
      clearTimeout(connectTimer); clearTimeout(disconnectTimer); clearTimeout(retryTimer);
      clearTimeout(trickleTimer); trickleTimer = 0;
      abort?.abort(); abort = null;
      options.onReset?.();
      const previous = peer; peer = null; previous?.close();
      const previousResource = resource; resource = '';
      if (previousResource) void fetch(previousResource, { method: 'DELETE', keepalive: true }).catch(() => {});
    }
    function retry(error, retryAfter = 0) {
      if (closed) return;
      release(); options.onError?.(error);
      const delay = Math.max(retryAfter, Math.min(15000, 1800 * 2 ** failures));
      failures = Math.min(failures + 1, 4);
      retryTimer = setTimeout(start, delay * (1 + Math.random() * 0.4));
    }
    async function start() {
      if (closed) return;
      const current = ++generation;
      const connection = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
      peer = connection; abort = new AbortController();
      const signal = abort.signal;
      const active = () => !closed && current === generation;
      let offer = '', pending = [], flushing = false, remoteReady = false, iceComplete = false;
      function fragment(candidates) {
        const lines = offer.split(/\r?\n/), medias = lines.filter(line => line.startsWith('m='));
        let text = lines.filter(line => /^a=ice-(?:ufrag|pwd):/.test(line)).slice(0, 2).join('\r\n') + '\r\n';
        const indices = [...new Set(candidates.map(candidate => candidate.sdpMLineIndex))];
        for (const index of indices) {
          const rows = candidates.filter(candidate => candidate.sdpMLineIndex === index);
          if (!medias[index]) continue;
          text += medias[index] + '\r\n' + 'a=mid:' + rows[0].sdpMid + '\r\n';
          for (const candidate of rows) text += 'a=' + candidate.candidate + '\r\n';
        }
        return text;
      }
      function scheduleTrickle(immediate = false) {
        if (flushing || !remoteReady || !pending.length || !active()) return;
        if (immediate) {
          clearTimeout(trickleTimer); trickleTimer = 0;
          void flush();
        } else if (!trickleTimer) {
          trickleTimer = setTimeout(() => { trickleTimer = 0; void flush(); }, 35);
        }
      }
      async function flush() {
        if (flushing || !remoteReady || !pending.length || !active()) return;
        flushing = true;
        const batch = pending; pending = [];
        try {
          const response = await fetch(resource, { method: 'PATCH', headers: { 'content-type': 'application/trickle-ice-sdpfrag', 'if-match': '*' }, body: fragment(batch), signal });
          if (response.status !== 204) {
            void response.body?.cancel().catch(() => {});
            throw new Error('WebRTC candidate exchange failed');
          }
        } catch (error) { if (active()) retry(error); }
        finally { flushing = false; scheduleTrickle(iceComplete); }
      }
      connection.addTransceiver('video', { direction: 'recvonly' });
      if (options.audio !== false) connection.addTransceiver('audio', { direction: 'recvonly' });
      connection.onicecandidate = event => {
        if (!active()) return;
        if (event.candidate) pending.push(event.candidate);
        else iceComplete = true;
        scheduleTrickle(iceComplete);
      };
      connection.ontrack = event => {
        if (!active()) return;
        // A receiver ending can precede the peer's failed/closed ICE state.
        // Clear the decoded frame on a terminal video event, not on a
        // temporary track mute or packet stall.
        if (event.track.kind === 'video') {
          event.track.addEventListener('ended', () => {
            if (active()) retry(new Error('WebRTC video track ended'));
          }, { once: true });
        }
        options.onTrack?.(event);
      };
      connection.onconnectionstatechange = () => {
        if (!active()) return;
        clearTimeout(disconnectTimer);
        options.onConnectionState?.(connection.connectionState);
        if (connection.connectionState === 'connected') {
          failures = 0;
          clearTimeout(connectTimer);
        } else if (connection.connectionState === 'disconnected') {
          disconnectTimer = setTimeout(() => { if (active()) retry(new Error('WebRTC connection lost')); }, 5000);
        } else if (['failed', 'closed'].includes(connection.connectionState)) {
          retry(new Error('WebRTC connection lost'));
        }
      };
      connectTimer = setTimeout(() => { if (active()) retry(new Error('WebRTC connection timeout')); }, 15000);
      try {
        await connection.setLocalDescription(await connection.createOffer());
        offer = connection.localDescription.sdp;
        const response = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/sdp', accept: 'application/sdp' }, body: offer, signal });
        if (!response.ok) {
          const seconds = Number(response.headers.get('retry-after'));
          void response.body?.cancel().catch(() => {});
          if (active()) retry(new Error('WebRTC signaling HTTP ' + response.status),
            Number.isFinite(seconds) ? Math.max(0, Math.min(15000, seconds * 1000)) : 0);
          return;
        }
        const location = new URL(response.headers.get('location') || '', target);
        if (location.origin !== target.origin || location.pathname !== target.pathname || !location.searchParams.get('resource')) throw new Error('Invalid WebRTC resource');
        if (!active()) { void fetch(location, { method: 'DELETE', keepalive: true }).catch(() => {}); return; }
        resource = location.href;
        await connection.setRemoteDescription({ type: 'answer', sdp: await response.text() });
        // Send the initial candidates as soon as the answer arrives. Group
        // candidates gathered later to avoid several authenticated PATCHes.
        remoteReady = true;
        scheduleTrickle(true);
      } catch (error) { if (active()) retry(error); }
    }
    void start();
    return { close() { closed = true; release(); }, restart() { retry(new Error('WebRTC playback stalled')); }, get peer() { return peer; } };
  }

export function playProctorWebRtcVideo({ url, video, audio = true, onStatus, onAudioBlocked }) {
  let closed = false;
  let media = null;
  let audible = false;
  let status = 'connecting';
  let waitingTimer = 0;
  let stalledTimer = 0;
  let playbackAttempt = 0;
  const changeStatus = next => {
    if (closed || status === next) return;
    status = next;
    onStatus?.(next);
  };
  const clearStall = () => {
    clearTimeout(waitingTimer); waitingTimer = 0;
    clearTimeout(stalledTimer); stalledTimer = 0;
  };
  const play = async () => {
    const attempt = ++playbackAttempt;
    video.muted = !audible;
    if (!video.srcObject) return;
    try {
      await video.play();
      if (attempt === playbackAttempt) checkPlaying();
    } catch (error) {
      if (attempt !== playbackAttempt || !audible || error?.name !== 'NotAllowedError') return;
      onAudioBlocked?.(true);
      video.muted = true;
      await video.play().catch(() => {});
    }
  };
  const checkPlaying = () => {
    if (!isProctorWebRtcPlaying(reader, video) || video.paused) return;
    clearStall();
    changeStatus('playing');
  };
  const watchStall = () => {
    if (reader?.peer?.connectionState !== 'connected' || stalledTimer) return;
    if (status === 'playing') {
      waitingTimer = setTimeout(() => changeStatus('stalled'), 1500);
    }
    stalledTimer = setTimeout(() => reader.restart(), 15000);
  };
  const reset = () => {
    playbackAttempt++;
    clearStall();
    media = null;
    video.pause();
    video.srcObject = null;
  };
  const reader = typeof RTCPeerConnection === 'undefined' ? null : createProctorWebRtcReader({
    url,
    audio,
    onTrack: ({ track }) => {
      media ??= new MediaStream();
      if (!media.getTracks().includes(track)) media.addTrack(track);
      if (track.kind !== 'video' || video.srcObject === media) return;
      video.srcObject = media;
      void play();
    },
    onReset: reset,
    onError: () => changeStatus('retrying'),
    onConnectionState: state => {
      if (state !== 'connected') return;
      if (status === 'connecting' || status === 'retrying') changeStatus('waiting');
      checkPlaying();
      if (status !== 'playing') watchStall();
    },
  });
  if (!reader) changeStatus('unsupported');
  video.addEventListener('playing', checkPlaying);
  video.addEventListener('waiting', watchStall);
  return {
    setAudible(enabled) {
      if (closed) return;
      audible = Boolean(audio && enabled);
      onAudioBlocked?.(false);
      void play();
    },
    close() {
      if (closed) return;
      closed = true;
      video.muted = true;
      video.removeEventListener('playing', checkPlaying);
      video.removeEventListener('waiting', watchStall);
      reader?.close();
    },
  };
}
