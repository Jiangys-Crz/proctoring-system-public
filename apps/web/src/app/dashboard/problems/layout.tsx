import type { ReactNode } from 'react';
import { ProblemBankNavigation } from '@/components/ProblemBankNavigation';

export default function ProblemBankLayout({ children }: { children: ReactNode }) {
  return <ProblemBankNavigation>{children}</ProblemBankNavigation>;
}
