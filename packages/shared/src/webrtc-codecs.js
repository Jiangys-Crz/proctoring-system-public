(function (root) {
  function preferCodecs(transceiver, mimeTypes, exclusive) {
    if (typeof transceiver.setCodecPreferences !== 'function') return false;
    try {
      // Older browsers validate preferences against receiver capabilities even
      // for sendonly transceivers. Preserve their exact codec dictionaries.
      const sender = root.RTCRtpSender?.getCapabilities?.('video')?.codecs;
      const receiver = root.RTCRtpReceiver?.getCapabilities?.('video')?.codecs;
      const parameters = (codec) => (codec.sdpFmtpLine || '').split(';').map(part => part.trim()).filter(Boolean).sort().join(';');
      const matches = (a, b) => a.mimeType.toLowerCase() === b.mimeType.toLowerCase()
        && a.clockRate === b.clockRate && a.channels === b.channels && parameters(a) === parameters(b);
      const codecs = receiver && sender
        ? receiver.filter(codec => sender.some(other => matches(codec, other)))
        : receiver || sender || [];
      const mime = codec => codec.mimeType.toLowerCase();
      if (!codecs.some(codec => mimeTypes.includes(mime(codec)))) return false;
      const candidates = exclusive ? codecs.filter(codec => mimeTypes.includes(mime(codec)) || mime(codec) === 'video/rtx') : codecs;
      const rank = codec => {
        const index = mimeTypes.indexOf(mime(codec));
        return index < 0 ? mimeTypes.length : index;
      };
      const ordered = [...candidates].sort((a, b) => rank(a) - rank(b));
      transceiver.setCodecPreferences(ordered);
      return true;
    } catch {
      // Codec preference is an optimisation. A platform-specific rejection
      // must not abort publishing; an empty list restores browser negotiation.
      try { transceiver.setCodecPreferences([]); } catch {}
      return false;
    }
  }
  root.proctorPreferH264 = function (transceiver) {
    return preferCodecs(transceiver, ['video/h264'], false);
  };
  root.proctorPreferVp8 = function (transceiver) {
    return preferCodecs(transceiver, ['video/vp8'], true);
  };
  root.proctorPreferRecordableVideo = function (transceiver, excludeH264 = false) {
    const codecs = excludeH264 ? ['video/vp9', 'video/av1'] : ['video/h264', 'video/vp9', 'video/av1'];
    return preferCodecs(transceiver, codecs, true);
  };
  root.proctorHasRecordableFallback = function () {
    return root.RTCRtpSender?.getCapabilities?.('video')?.codecs.some(codec => ['video/vp9', 'video/av1'].includes(codec.mimeType.toLowerCase())) === true;
  };
})(globalThis);
