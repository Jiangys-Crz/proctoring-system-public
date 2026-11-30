(function (root) {
  root.proctorCapturePolicy = function (session, requirements, live = {}) {
    const active = Boolean(session?.id && session.status !== 'FINISHED');
    const requireFrontCamera = requirements?.requireFrontCamera === true;
    return {
      captureScreen: active,
      captureCamera: active && requireFrontCamera,
      previewScreen: active && live.screen === true,
      previewCamera: active && requireFrontCamera && live.camera === true,
      channels: active
        ? ['DESKTOP_SCREEN', ...(requireFrontCamera ? ['DESKTOP_CAMERA'] : [])]
        : []
    };
  };
})(globalThis);
