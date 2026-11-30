import type { ZodType } from 'zod';
import { parseBody, RequestParseError } from './http';
import { boundedUploadForm, UploadSecurityError } from './upload-security';

const answerFileMaxBytes = 8 * 1024 ** 2;
export type SubmissionAnswerFile = { name: string; content: Uint8Array<ArrayBuffer> };

export async function parseSubmissionBody<T extends { code: string }>(
  request: Request, schema: ZodType<T>, formFields: readonly string[],
) {
  if (!/^multipart\/form-data(?:;|$)/i.test(request.headers.get('content-type') || '')) {
    return { input: await parseBody(request, schema, 4 * 1024 ** 2), file: null };
  }
  const form = await boundedUploadForm(request, answerFileMaxBytes + 16 * 1024);
  const files = form.getAll('file');
  if (files.length !== 1 || !(files[0] instanceof File)) throw new RequestParseError('请选择一个答案文件');
  const file = files[0];
  if (file.size > answerFileMaxBytes) throw new UploadSecurityError('答案文件不能超过 8 MiB', 413);
  if (!file.size || !file.name || file.name.length > 255 || /[\\/\u0000-\u001f\u007f]/.test(file.name)) {
    throw new RequestParseError('答案文件为空或文件名无效');
  }
  if (Array.from(form.keys()).some(key => key !== 'file' && !formFields.includes(key))
    || formFields.some(key => form.getAll(key).length !== 1 || typeof form.get(key) !== 'string')) {
    throw new RequestParseError('答案上传参数无效');
  }
  const raw = Object.fromEntries(formFields.map(key => [key, key === 'pid' ? Number(form.get(key)) : form.get(key)]));
  const parsed = schema.safeParse({ ...raw, code: '' });
  if (!parsed.success) throw new RequestParseError('请求参数不正确', parsed.error.flatten());
  return { input: parsed.data, file };
}

export async function readSubmissionAnswerFile(problemType: string, code: string, file: File | null): Promise<SubmissionAnswerFile | null> {
  if (!file) {
    if (!code.length) throw new RequestParseError('请填写提交内容');
    return null;
  }
  if (problemType !== 'submit_answer') throw new RequestParseError('只有提交答案题可以提交答案文件');
  return { name: file.name, content: new Uint8Array(await file.arrayBuffer()) };
}

function hasZipDirectory(content: Uint8Array | undefined) {
  if (!content || content.byteLength < 22) return false;
  const data = new DataView(content.buffer, content.byteOffset, content.byteLength);
  if (data.getUint32(0, true) !== 0x04034b50) return false;
  // Scan only the end record and its bounded comment. The sandbox handles
  // extraction and CRC checks under its own per-case resource limits.
  for (let i = data.byteLength - 22, first = Math.max(0, i - 65_535); i >= first; i--) {
    if (data.getUint32(i, true) !== 0x06054b50 || i + 22 + data.getUint16(i + 20, true) !== data.byteLength) continue;
    const entriesOnDisk = data.getUint16(i + 8, true);
    const directorySize = data.getUint32(i + 12, true);
    const directoryOffset = data.getUint32(i + 16, true);
    if (data.getUint32(i + 4, true) === 0 && entriesOnDisk > 0 && entriesOnDisk === data.getUint16(i + 10, true)
      && directorySize >= 46 && directoryOffset >= 30 && directoryOffset + directorySize <= i
      && data.getUint32(directoryOffset, true) === 0x02014b50) return true;
  }
  return false;
}

export function validateSubmissionAnswerFormat(config: unknown, file: SubmissionAnswerFile | null) {
  if (!config || typeof config !== 'object' || !('subType' in config) || config.subType !== 'multi') return;
  if (!hasZipDirectory(file?.content)) {
    throw new RequestParseError('多文件答案须打包为 ZIP 后上传');
  }
}
