import type { Metadata } from 'next';
import { ExamPicker } from '../ExamPicker';

export const metadata: Metadata = { title: 'XCPC 大屏' };

export default function ContestDisplayManagementPage() {
  return <ExamPicker mode="displays" />;
}
