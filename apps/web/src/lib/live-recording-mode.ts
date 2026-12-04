import type { LiveChannel } from './media-read-token';
import type { LiveRecordingMode } from './media-recording-control';

type ExamPolicy = { saveFullRecording: boolean; saveIncidentRecording: boolean; reactionEnabled: boolean; recordingsDeletedAt: Date | null };

export function liveRecordingMode(exam: ExamPolicy | null | undefined, channel: LiveChannel): LiveRecordingMode {
  if (!exam || exam.recordingsDeletedAt) return '000';
  return `${exam.saveFullRecording ? 1 : 0}${exam.saveIncidentRecording ? 1 : 0}${exam.reactionEnabled && channel !== 'MOBILE_CAMERA' ? 1 : 0}`;
}
