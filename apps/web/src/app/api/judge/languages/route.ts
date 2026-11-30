import { AuthError, requireUser } from '@/lib/auth';
import { nativeJudgeLanguages } from '@/lib/native-judge';
import { fail, ok, toErrorMessage } from '@/lib/http';

export async function GET() {
  try {
    await requireUser();
    return ok(nativeJudgeLanguages);
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}
