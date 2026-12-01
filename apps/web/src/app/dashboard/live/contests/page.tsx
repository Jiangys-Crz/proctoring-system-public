import type { Metadata } from 'next';
import { ExamPicker } from '../ExamPicker';

export const metadata: Metadata = { title: 'XCPC 直播' };

export default function ContestLiveManagementPage() {
  return <ExamPicker mode="contests" />;
}
