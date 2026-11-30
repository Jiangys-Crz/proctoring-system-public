import type { Metadata } from 'next';
import { ExamPicker } from '../ExamPicker';

export const metadata: Metadata = { title: 'XCPC Live' };

export default function ContestLiveManagementPage() {
  return <ExamPicker mode="contests" />;
}
