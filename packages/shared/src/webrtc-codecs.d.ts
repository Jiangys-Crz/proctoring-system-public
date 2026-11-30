declare global {
  var proctorPreferH264: (transceiver: RTCRtpTransceiver) => boolean;
  var proctorPreferVp8: (transceiver: RTCRtpTransceiver) => boolean;
  var proctorPreferRecordableVideo: (transceiver: RTCRtpTransceiver, excludeH264?: boolean) => boolean;
  var proctorHasRecordableFallback: () => boolean;
}
export {};
