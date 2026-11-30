import { AuthError, requireSuperAdmin } from '@/lib/auth';
import { fail, ok, options, RequestParseError, toErrorMessage } from '@/lib/http';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';
import { importNativeProblems, NativeProblemError } from '@/lib/native-problems';
import { MAX_HYDRO_ZIP_BYTES, readHydroProblemPackage } from '@/lib/native-problem-package';
import { boundedUploadForm, UploadSecurityError } from '@/lib/upload-security';

const shared = globalThis as typeof globalThis & { nativeProblemImportAdmission?: ReturnType<typeof createRequestAdmission> };
const admit = shared.nativeProblemImportAdmission ??= createRequestAdmission(1, 0, 1000);

export async function POST(request: Request) {
  let release: (() => void) | undefined;
  try {
    await requireSuperAdmin(request);
    release = await admit(request.signal);
    const form = await boundedUploadForm(request, MAX_HYDRO_ZIP_BYTES + 16 * 1024);
    const file = form.get('file');
    if (!(file instanceof File)) return fail('请选择 Hydro 题包 ZIP');
    const rows = await readHydroProblemPackage(file, MAX_HYDRO_ZIP_BYTES, request.signal);
    const problems = await importNativeProblems(rows, undefined, request.signal);
    return ok({ problems, count: problems.length }, { status: 201 });
  } catch (error) {
    if (request.signal.aborted) return fail('题包导入已取消', 408);
    if (error instanceof AuthError || error instanceof UploadSecurityError || error instanceof NativeProblemError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    if (isRequestAdmissionError(error)) {
      const response = fail('已有一个题包正在导入，请稍后重试', 503);
      response.headers.set('Retry-After', '3');
      return response;
    }
    return fail(toErrorMessage(error), 500);
  } finally { release?.(); }
}

export const OPTIONS = options;
