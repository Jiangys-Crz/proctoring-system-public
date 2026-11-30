(function (root) {
  // One decoded bitmap and one IPC read at a time: slow Windows 7 machines
  // discard older frames at the producer instead of growing a media queue.
  root.proctorCaptureWindows7Screen = async function (api) {
    if (typeof root.__proctorCaptureWindows7 === 'function') return root.__proctorCaptureWindows7(api);
    const id = await api.startWindows7ScreenCapture();
    let canvas, context;
    let closed = false, sequence = 0, track;
    const close = () => {
      if (closed) return;
      closed = true;
      void api.stopWindows7ScreenCapture(id).catch(() => {});
    };
    const draw = async () => {
      const frame = await api.readWindows7ScreenFrame(id, sequence);
      if (closed) return;
      if (!Number.isSafeInteger(frame?.sequence) || frame.sequence <= sequence) throw new Error('屏幕画面读取顺序异常');
      const bitmap = await createImageBitmap(new Blob([frame.jpeg], { type: 'image/jpeg' }));
      try {
        if (closed) return;
        if (!bitmap.width || !bitmap.height || bitmap.width > 1920 || bitmap.height > 1080) throw new Error('完整屏幕尺寸异常');
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width; canvas.height = bitmap.height;
        }
        context.drawImage(bitmap, 0, 0);
        sequence = frame.sequence;
        track?.requestFrame?.();
      } finally { bitmap.close(); }
    };
    try {
      canvas = document.createElement('canvas');
      context = canvas.getContext('2d', { alpha: false });
      if (!context || typeof canvas.captureStream !== 'function') throw new Error('当前设备无法建立屏幕采集画面');
      await draw();
      if (!sequence) throw new Error('未收到完整屏幕画面');
      let stream = canvas.captureStream(0);
      track = stream.getVideoTracks()[0];
      if (!track) throw new Error('未获得屏幕视频轨道');
      if (typeof track.requestFrame !== 'function') {
        track.stop();
        stream = canvas.captureStream(15);
        track = stream.getVideoTracks()[0];
        if (!track) throw new Error('未获得屏幕视频轨道');
      } else {
        track.requestFrame();
      }
      const stop = track.stop.bind(track);
      track.stop = () => { close(); stop(); };
      track.addEventListener('ended', close, { once: true });
      void (async () => {
        try { while (!closed) await draw(); }
        catch (error) {
          if (closed) return;
          console.warn('[windows7-screen]', error);
          close(); stop();
          track.dispatchEvent(new Event('ended'));
        }
      })();
      return stream;
    } catch (error) { close(); throw error; }
  };
})(globalThis);
