// Isolated synthetic media only. Server recording uses the authenticated WHIP publishers.
(function () {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const state = { peers: {}, streams: {}, locations: {}, drawing: {} };
  globalThis.reactionE2E = state;
  globalThis.startReactionPublisher = async function (fixture) {
    const headers = { 'x-proctor-session-token': fixture.clientToken };
    const channels = ['DESKTOP_SCREEN', 'DESKTOP_CAMERA'];
    channels.forEach((channel, index) => {
      const canvas = document.createElement('canvas');
      canvas.width = 640; canvas.height = index ? 480 : 360;
      canvas.style.width = '48%'; document.body.appendChild(canvas);
      const ctx = canvas.getContext('2d');
      const draw = () => {
        const now = Date.now();
        ctx.fillStyle = index ? '#10283f' : '#1c2842'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#ffffff'; ctx.font = 'bold 25px monospace';
        ctx.fillText((index ? 'SIMULATED CAMERA / ' : 'SIMULATED DESKTOP / ') + (fixture.examNumber || 'team007'), 12, 42);
        ctx.font = 'bold 25px monospace'; ctx.fillText(new Date(now).toISOString(), 12, 90);
        ctx.font = '17px monospace'; ctx.fillText('Synthetic publisher clock / Reaction E2E', 12, 124);
        const x = 35 + ((now % 5000) / 5000) * 550;
        ctx.fillStyle = index ? '#fbbf24' : '#38bdf8'; ctx.beginPath(); ctx.arc(x, 220, 28, 0, Math.PI * 2); ctx.fill();
        ctx.font = '18px monospace'; ctx.fillText('Frame epoch: ' + Math.floor(now / 33.333), 12, canvas.height - 20);
      };
      draw();
      state.drawing[channel] = setInterval(draw, 1000 / 30);
      state.streams[channel] = canvas.captureStream(30);
    });
    state.stopChannel = async channel => {
      clearInterval(state.drawing[channel]);
      state.streams[channel]?.getTracks().forEach(track => track.stop());
      state.peers[channel]?.close();
      const location = state.locations[channel];
      delete state.locations[channel];
      if (location) await fetch(location, { method: 'DELETE', headers });
    };
    state.stop = async () => { await Promise.all(channels.map(state.stopChannel)); };
    async function publish(channel) {
      const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
      state.peers[channel] = peer;
      const stream = state.streams[channel];
      const transceiver = peer.addTransceiver(stream.getVideoTracks()[0], { direction: 'sendonly', streams: [stream] });
      // Headless fixtures can use a software codec regardless of GPU availability.
      const softwareCodec = globalThis.proctorHasRecordableFallback();
      if (!globalThis.proctorPreferRecordableVideo(transceiver, softwareCodec)) throw new Error('Use a browser with a recordable WHIP video codec');
      await peer.setLocalDescription(await peer.createOffer());
      if (peer.iceGatheringState !== 'complete') await new Promise(resolve => {
        const deadline = setTimeout(resolve, 3000);
        peer.addEventListener('icegatheringstatechange', () => { if (peer.iceGatheringState === 'complete') { clearTimeout(deadline); resolve(); } });
      });
      const url = '/api/client/whip?sessionId=' + encodeURIComponent(fixture.sessionId) + '&channel=' + channel;
      const response = await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/sdp' }, body: peer.localDescription.sdp });
      if (!response.ok) throw new Error(channel + ' WHIP HTTP ' + response.status + ': ' + (await response.text()).slice(0, 150));
      state.locations[channel] = response.headers.get('location');
      await peer.setRemoteDescription({ type: 'answer', sdp: await response.text() });
      const deadline = Date.now() + 20000;
      while (peer.connectionState !== 'connected' && Date.now() < deadline) await sleep(100);
      if (peer.connectionState !== 'connected') throw new Error(channel + ' WHIP ICE ' + peer.connectionState);
    }
    await Promise.all(channels.map(publish));
    state.publisherStats = async () => Promise.all(channels.map(async channel => {
      const peer = state.peers[channel], reports = await peer.getStats();
      const outbound = [...reports.values()].find(item => item.type === 'outbound-rtp' && item.kind === 'video' && item.framesEncoded > 0);
      return { channel, connectionState: peer.connectionState, codec: reports.get(outbound?.codecId)?.mimeType, framesEncoded: outbound?.framesEncoded || 0 };
    }));
  };
  globalThis.startReactionViewers = async function (fixture) {
    const { createProctorWebRtcReader } = await import('/live-webrtc.js');
    state.readers = [];
    ['DESKTOP_SCREEN', 'DESKTOP_CAMERA'].forEach(channel => {
      const video = document.createElement('video'); video.autoplay = true; video.muted = true; video.playsInline = true; video.style.width = '48%';
      video.dataset.channel = channel; document.body.appendChild(video);
      const reader = createProctorWebRtcReader({
        url: '/api/media/whep?sessionId=' + encodeURIComponent(fixture.sessionId) + '&channel=' + channel,
        audio: false,
        onTrack: event => { if (event.track.kind === 'video') { video.srcObject = event.streams[0] || new MediaStream([event.track]); video.play().catch(() => {}); } },
      });
      state.readers.push({ channel, reader, video });
    });
    state.readerStats = async () => Promise.all(state.readers.map(async ({ channel, reader, video }) => {
      let framesDecoded = 0, bytesReceived = 0;
      if (reader.peer) for (const item of (await reader.peer.getStats()).values()) if (item.type === 'inbound-rtp' && item.kind === 'video') { framesDecoded += item.framesDecoded || 0; bytesReceived += item.bytesReceived || 0; }
      return { channel, connectionState: reader.peer?.connectionState, width: video.videoWidth, height: video.videoHeight, framesDecoded, bytesReceived };
    }));
    state.closeReaders = () => state.readers.forEach(value => value.reader.close());
  };
})();
