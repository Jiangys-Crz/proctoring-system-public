import { z, type ZodSchema } from 'zod';
import { parseBody, RequestParseError } from './http';
import { boundedUploadForm, UploadSecurityError } from './upload-security';
import { AUTHORING_REQUEST_MAX_BYTES } from './problem-authoring-images';
import { AUTHORING_LIMITS } from './problem-authoring';
import { isProblemConfigFile, MAX_PROBLEM_CONFIG_BYTES, safeProblemFileName } from './native-problem-config';
import { MAX_PROBLEM_BYTES, MAX_PROBLEM_FILE_BYTES, readTestdataArchive, type ProblemFile } from './native-problem-package';

const scopedFile = z.object({ scope: z.enum(['public', 'testdata']), name: z.string().min(1).max(255) });
const caseText = z.string().max(AUTHORING_LIMITS.testText)
  .refine(value => Buffer.byteLength(value) <= AUTHORING_LIMITS.testText, '单个测评数据文本不能超过 1 MiB');
export const JudgeAuthoringSchema = z.object({
  configYaml: z.string().max(MAX_PROBLEM_CONFIG_BYTES).optional(),
  removeFiles: z.array(scopedFile).max(1500).optional(),
  renameFiles: z.array(scopedFile.extend({ newName: z.string().min(1).max(255) })).max(1500).optional(),
  manualCases: z.array(z.object({ input: caseText, output: caseText })).max(AUTHORING_LIMITS.items).optional(),
}).optional();
export type JudgeAuthoringChanges = NonNullable<z.infer<typeof JudgeAuthoringSchema>>;

export async function parseProblemAuthoringRequest<T>(request: Request, schema: ZodSchema<T>) {
  const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'multipart/form-data') {
    return { input: await parseBody(request, schema, AUTHORING_REQUEST_MAX_BYTES), files: [] as ProblemFile[], archiveConfig: undefined };
  }
  try {
    // Admission happens before loading the multipart body. Keep the existing
    // binary per-problem cap plus room for JSON metadata and multipart headers.
    const form = await boundedUploadForm(request, MAX_PROBLEM_BYTES + AUTHORING_REQUEST_MAX_BYTES + 1024 * 1024);
    const fields = form.getAll('payload');
    if (fields.length !== 1 || typeof fields[0] !== 'string' || Buffer.byteLength(fields[0]) > AUTHORING_REQUEST_MAX_BYTES) {
      throw new RequestParseError('缺少有效的题目保存参数');
    }
    const input = await parseBody(new Request(request.url, { method: 'POST', body: fields[0] }), schema, AUTHORING_REQUEST_MAX_BYTES);
    const uploads: Array<{ scope: ProblemFile['scope']; name: string; blob: File }> = [];
    const seen = new Set<string>();
    let bytes = 0;
    for (const [key, blob] of form) {
      if (key === 'payload') continue;
      const separator = key.indexOf(':');
      const scope = key.slice(0, separator);
      const name = key.slice(separator + 1);
      if (separator < 1 || (scope !== 'public' && scope !== 'testdata') || typeof blob === 'string'
        || !safeProblemFileName(name, scope) || seen.has(key) || (scope === 'testdata' && isProblemConfigFile(name))) {
        throw new RequestParseError('上传文件的名称或分类无效，评测配置请在评测设置中保存');
      }
      seen.add(key);
      bytes += blob.size;
      if (blob.size > MAX_PROBLEM_FILE_BYTES || bytes > MAX_PROBLEM_BYTES || uploads.length >= 1500) {
        throw new UploadSecurityError('单个文件不能超过 32 MiB，题目文件合计不能超过 48 MiB', 413);
      }
      uploads.push({ scope, name, blob });
    }
    const files: ProblemFile[] = [];
    const finalNames = new Set<string>();
    let archiveConfig: string | undefined;
    let unpacked = 0;
    function addFile(file: ProblemFile) {
      const key = `${file.scope}:${file.name}`;
      if (finalNames.has(key)) throw new RequestParseError(`上传文件重名：${file.name}`);
      unpacked += file.content.byteLength;
      if (files.length >= 1500 || unpacked > MAX_PROBLEM_BYTES) throw new UploadSecurityError('题目上传的文件超过大小或数量上限', 413);
      finalNames.add(key);
      files.push(file);
    }
    for (const { name, scope, blob } of uploads) {
      request.signal.throwIfAborted();
      if (scope === 'testdata' && name.toLowerCase().endsWith('.zip')) {
        const archive = await readTestdataArchive(blob, MAX_PROBLEM_BYTES - unpacked, request.signal);
        if (archive.configYaml !== undefined) {
          if (archiveConfig !== undefined) throw new RequestParseError('本次上传中有多个测试数据 ZIP 提供评测配置');
          archiveConfig = archive.configYaml;
        }
        for (const file of archive.files) addFile(file);
      } else addFile({ name, scope, content: new Uint8Array(await blob.arrayBuffer()) });
    }
    return { input, files, archiveConfig };
  } catch (error) {
    if (request.signal.aborted) throw new UploadSecurityError('上传已取消，请重试', 408);
    throw error;
  }
}
