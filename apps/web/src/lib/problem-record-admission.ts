import { createRequestAdmission, isRequestAdmissionError, RequestAdmissionError } from './request-admission';
import { fail } from './http';

const shared = globalThis as typeof globalThis & { problemRecordAdmission?: ReturnType<typeof createRequestAdmission> };
const acquireRead = shared.problemRecordAdmission ??= createRequestAdmission(4, 64, 3000);

export async function admittedProblemRecordRead(request: Request, work: () => Promise<Response>) {
  let release: (() => void) | undefined;
  try {
    release = await acquireRead(request.signal);
    if (request.signal.aborted) throw new RequestAdmissionError();
    return await work();
  } catch (error) {
    if (!isRequestAdmissionError(error)) throw error;
    const response = fail('题库记录加载繁忙，请稍后重试', 503);
    response.headers.set('Retry-After', '2');
    return response;
  } finally { release?.(); }
}
