import { BlobReader, Uint8ArrayReader, ZipReader, type FileEntry } from '@zip.js/zip.js';
import { RequestParseError } from './http';
import { compileProblemDraft, validateProblemDraft, type ProblemDraft } from './problem-authoring';
import { problemFullScore } from './problem-score';
import { parseObjectiveContent } from '@cwnupaa/proctor-shared';
import { isProblemConfigFile, managedProblemConfig, problemConfigRecord, problemConfigYaml, readProblemIni, readProblemYaml, safeProblemFileName } from './native-problem-config';

export const MAX_HYDRO_ZIP_BYTES = 64 * 1024 * 1024;
export const MAX_HYDRO_MIGRATION_ZIP_BYTES = 128 * 1024 * 1024;
export const MAX_PROBLEM_BYTES = 48 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 192 * 1024 * 1024;
export const MAX_PROBLEM_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 5000;
export const hydroPidPattern = /^(?:[a-z0-9]{1,10}-)?[a-z][0-9a-z]*$/i;

export type ProblemFile = { name: string; scope: 'public' | 'testdata'; content: Uint8Array };
export type PackagedProblem = {
  sourceId?: number;
  pid?: string;
  title: string;
  tags: string[];
  difficulty: number;
  content: string;
  config: Record<string, unknown>;
  files: ProblemFile[];
  score: number;
  draft?: ProblemDraft;
};

function fail(message: string): never { throw new RequestParseError(message); }
const record = problemConfigRecord;
function text(file: Uint8Array) { return Buffer.from(file).toString('utf8'); }

function zipPath(path: string) {
  const normalized = path.replace(/^(?:\.\/)+/, '').replace(/\/$/, '');
  if (normalized && normalized.length <= 512 && normalized.split('/').every(segment =>
    segment !== '.' && segment !== '..' && segment && !/[\\\u0000-\u001f:\u007f]/.test(segment)
    && Buffer.byteLength(segment) <= 255)) return normalized;
  if (!normalized) return '';
  return fail(`题包中包含不安全的路径 ${path.slice(0, 100)}`);
}

export function importedObjectiveDraft(title: string, content: string, config: Record<string, unknown>): ProblemDraft | undefined {
  if (config.type !== 'objective' || !record(config.answers)) return;
  if (content.startsWith('{') && !content.startsWith('{{')) {
    try {
      const locales: unknown = JSON.parse(content);
      if (!record(locales) || Object.keys(locales).length !== 1) return;
      const source = Object.values(locales)[0];
      if (typeof source !== 'string') return;
      content = source;
    } catch { return; }
  }
  const parsed = parseObjectiveContent(content);
  if (parsed.questions.length !== Object.keys(config.answers).length) return;
  const questions: Extract<ProblemDraft, { kind: 'objective' }>['questions'] = [];
  let prompt = '';
  for (const block of parsed.blocks) {
    if ('markdown' in block) { prompt = block.markdown; continue; }
    const q = block.question;
    const answer = config.answers[q.id];
    if (!Array.isArray(answer) || answer.length !== 2 || !Number.isInteger(answer[1])) return;
    const [value, score] = answer;
    const options = q.options.map((content, i) => ({ id: String.fromCharCode(65 + i), content: content.trimEnd() }));
    const question = prompt.replace(/^\s*---\s*\n/, '').replace(/^\s*##\s+\d+\.\s+(单选题|多选题|判断题|填空题)（\d+ 分）\s*\n/, '').trim();
    const common = { id: `q${questions.length + 1}`, content: question, score, options, answers: [] as string[], answerText: '' };
    if (q.kind === 'input') {
      if (typeof value !== 'string') return;
      questions.push({ ...common, kind: 'fill', answerText: value });
    } else if (q.kind === 'select' && typeof value === 'string') {
      const boolean = options.length === 2 && options[0].content === '正确' && options[1].content === '错误';
      if (boolean && !['A', 'B'].includes(value)) return;
      questions.push({ ...common, kind: boolean ? 'boolean' : 'single', answers: [boolean ? (value === 'A' ? 'true' : 'false') : value] });
    } else if (q.kind === 'multiselect' && (typeof value === 'string' || Array.isArray(value))) {
      questions.push({ ...common, kind: 'multiple', answers: typeof value === 'string' ? value.split(',') : value, partialCredit: Array.isArray(value) });
    } else return;
    prompt = '';
  }
  const draft: ProblemDraft = { kind: 'objective', title, questions, ...(prompt.trim() ? { closingMarkdown: prompt } : {}) };
  return validateProblemDraft(draft).length ? undefined : draft;
}

export function authoredProblem(draft: ProblemDraft): PackagedProblem {
  const compiled = compileProblemDraft(draft);
  return {
    title: compiled.title.trim(), content: compiled.content, config: compiled.config, score: compiled.total,
    files: compiled.files.map(file => ({ ...file, scope: 'testdata', content: Buffer.from(file.content) })),
    tags: [], difficulty: 0, draft,
  };
}

export function configuredProblem({ title, content, config }: Pick<PackagedProblem, 'title' | 'content' | 'config'>,
  retained: ReadonlySet<string>, rawYaml?: string): PackagedProblem {
  const normalized = managedProblemConfig(config, retained);
  const original = rawYaml !== undefined && JSON.stringify(normalized) === JSON.stringify(config)
    ? rawYaml : problemConfigYaml(normalized);
  return {
    title, content, config: normalized, tags: [], difficulty: 0, score: problemFullScore({ config: normalized }) ?? 100,
    files: [{ name: 'config.yaml', scope: 'testdata', content: Buffer.from(original) }],
  };
}

function statement(files: Map<string, Uint8Array>, prefix: string) {
  const plain = files.get(`${prefix}problem.md`);
  if (plain) return text(plain);
  if (files.has(`${prefix}problem.pdf`)) return '@[PDF](file://problem.pdf)';
  const languages: Record<string, string> = {};
  for (const [path, data] of files) {
    if (!path.startsWith(prefix)) continue;
    const name = path.slice(prefix.length);
    const localized = name.match(/^problem[_.]([a-zA-Z_]+)\.(md|pdf)$/);
    if (localized) languages[localized[1]] = localized[2] === 'pdf' ? `@[PDF](file://${name})` : text(data);
  }
  return Object.keys(languages).length ? JSON.stringify(languages) : '';
}

function packageProblem(files: Map<string, Uint8Array>, prefix: string): PackagedProblem {
  const info = readProblemYaml(text(files.get(`${prefix}problem.yaml`)!), `${prefix}problem.yaml`);
  const rawTitle = info.title || info.name;
  if (typeof rawTitle !== 'string' || !rawTitle.trim() || rawTitle.trim().length > 255) fail(`${prefix}problem.yaml 缺少有效题目标题`);
  const title = rawTitle.trim();
  const content = statement(files, prefix) || statement(files, `${prefix}statement/`)
    || statement(files, `${prefix}problem_statement/`) || String(info.content ?? 'No content');
  if (Buffer.byteLength(content) > 2 * 1024 * 1024) fail(`${title} 的题面超过 2 MiB`);
  const tags = Array.isArray(info.tag) ? info.tag.slice(0, 100).map(tag => String(tag).slice(0, 100)) : [];
  const difficulty = Number.isSafeInteger(info.difficulty) && Math.abs(info.difficulty as number) <= 2_147_483_647 ? info.difficulty as number : 0;
  const pid = typeof info.pid === 'string' && info.pid.length <= 100 && hydroPidPattern.test(info.pid) ? info.pid : undefined;
  const source = prefix.split('/').at(-2) || '';
  const sourceId = /^\d+$/.test(source) && Number(source) > 0 && Number(source) < 2_147_483_647 ? Number(source) : undefined;
  const result = new Map<string, ProblemFile>();
  const testConfig = ['config.yaml', 'config.yml', 'Config.yaml', 'Config.yml']
    .map(name => files.get(`${prefix}testdata/${name}`)).find(Boolean);
  const legacyConfig = files.get(`${prefix}testdata/config.ini`);
  const rawYaml = testConfig && text(testConfig);
  const config: Record<string, unknown> = rawYaml !== undefined ? readProblemYaml(rawYaml, `${prefix}testdata 配置`)
    : legacyConfig ? readProblemIni(text(legacyConfig)) : {};
  if (record(info.limits)) {
    if (Number(info.limits.time_limit) > 0) config.time = `${Number(info.limits.time_limit) * 1000}ms`;
    if (Number(info.limits.memory) > 0) config.memory = `${Number(info.limits.memory)}m`;
  }
  const add = (scope: ProblemFile['scope'], name: string, content: Uint8Array) => {
    if (!safeProblemFileName(name, scope)) fail(`${title} 包含不支持的文件名：${name}`);
    if (scope === 'testdata' && isProblemConfigFile(name)) return;
    result.set(`${scope}/${name}`, { name, scope, content });
  };
  for (const [path, data] of files) {
    if (!path.startsWith(prefix)) continue;
    const relative = path.slice(prefix.length);
    const [directory, group, name, ...rest] = relative.split('/');
    if (directory === 'testdata' && group) {
      add('testdata', relative.slice('testdata/'.length), data);
      continue;
    }
    if (rest.length) continue;
    if (['attachments', 'generators', 'include'].includes(directory) && group) add('testdata', name || group, data);
    if (['additional_file', 'attachments', 'statement', 'problem_statement'].includes(directory) && group && !name) add('public', group, data);
    if (!group && /^problem(?:[_.][a-zA-Z_]+)?\.pdf$/.test(directory)) add('public', directory, data);
    if (directory === 'data' && name) {
      add('testdata', name, data);
      if (group === 'sample') add('public', name, data);
    }
    if (directory === 'output_validators' && name && name !== 'testlib.h') {
      add('testdata', name, data);
      if (group === 'checker') { config.checker_type = 'testlib'; config.checker = name; }
      if (group === 'interactor') { config.type = 'interactive'; config.interactor = name; }
    }
    if (['attachments', 'include'].includes(directory) && group && !name) {
      for (const key of ['user_extra_files', 'judge_extra_files']) {
        config[key] = [...new Set([...(Array.isArray(config[key]) ? config[key] : []), group])];
      }
    }
  }
  const ini = files.get(`${prefix}domjudge-problem.ini`);
  const limit = ini && text(ini).match(/^\s*timelimit\s*=\s*([\d.]+)\s*$/m)?.[1];
  if (limit && Number(limit) > 0) config.time = `${Number(limit) * 1000}ms`;
  const referenced = new Set([...result.values()].filter(file => file.scope === 'testdata').map(file => file.name));
  const normalized = configuredProblem({ title, content, config }, referenced);
  const problemFiles = [...result.values(), ...normalized.files];
  if (referenced.size >= 1500) fail(`${title} 的测试文件超过 1500 个`);
  if (problemFiles.reduce((total, file) => total + file.content.length, 0) > MAX_PROBLEM_BYTES) fail(`${title} 的附件和测试数据超过 48 MiB`);
  const draft = importedObjectiveDraft(title, content, normalized.config);
  return { ...normalized, sourceId, pid, tags, difficulty, files: problemFiles, draft };
}

/** Read Hydro ZIPs without extracting external paths or trusting declared decompressed lengths. */
export async function readHydroProblemPackage(archive: Uint8Array | Blob, maxZipBytes = MAX_HYDRO_ZIP_BYTES, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const size = archive instanceof Blob ? archive.size : archive.byteLength;
  if (!size || size > maxZipBytes) fail(`请选择不超过 ${maxZipBytes / (1024 * 1024)} MiB 的 Hydro 题包 ZIP`);
  const zip = new ZipReader(archive instanceof Blob ? new BlobReader(archive) : new Uint8ArrayReader(archive));
  const files = new Map<string, Uint8Array>();
  let extracted = 0;
  try {
    const entries: Array<{ entry: FileEntry; path: string }> = [];
    let count = 0;
    for await (const entry of zip.getEntriesGenerator()) {
      signal?.throwIfAborted();
      if (++count > MAX_ENTRIES) fail('ZIP 包含的目录和文件数量超过 5000');
      const path = zipPath(entry.filename);
      if (entry.directory) continue;
      if (!path || entry.encrypted || entry.uncompressedSize > MAX_PROBLEM_FILE_BYTES) fail(`${path || 'ZIP 条目'} 加密或超过 32 MiB`);
      entries.push({ entry, path });
    }
    const roots = entries.filter(({ path }) => /(?:^|\/)problem\.yaml$/.test(path)).map(({ path }) => path.slice(0, -'problem.yaml'.length));
    const selected = roots.includes('') ? [''] : roots.filter(root => !roots.some(other => other !== root && root.startsWith(other)));
    if (!selected.length || selected.length > 200) fail('ZIP 需包含 1～200 个以 problem.yaml 定义的 Hydro 题目');
    for (const { entry, path } of entries) {
      signal?.throwIfAborted();
      if (!selected.some(root => path.startsWith(root))) continue;
      if (files.has(path)) fail(`ZIP 中存在重复文件 ${path}`);
      files.set(path, await readProblemZipFile(entry, bytes => {
        extracted += bytes;
        if (extracted > MAX_EXTRACTED_BYTES) fail('ZIP 解压后的文件体积超过限制');
      }, signal));
    }
    return selected.map(prefix => packageProblem(files, prefix));
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof RequestParseError) throw error;
    return fail('无法打开 Hydro 题包 ZIP，请检查文件完整性和编码');
  } finally { await zip.close(); }
}

async function readProblemZipFile(entry: FileEntry, count: (bytes: number) => void, signal?: AbortSignal) {
  const chunks: Uint8Array[] = [];
  let length = 0;
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      length += chunk.byteLength;
      if (length > MAX_PROBLEM_FILE_BYTES) fail('ZIP 解压后的文件体积超过限制');
      count(chunk.byteLength);
      chunks.push(chunk);
    },
  });
  await entry.getData(writable, { checkSignature: true, useWebWorkers: false, signal });
  return Buffer.concat(chunks, length);
}

/** Hydro testdata ZIP uploads expand within the private file scope. */
export async function readTestdataArchive(archive: Blob, availableBytes: number, signal?: AbortSignal) {
  const zip = new ZipReader(new BlobReader(archive));
  const files: ProblemFile[] = [];
  const seen = new Set<string>();
  let extracted = 0;
  let count = 0;
  let configYaml: string | undefined;
  try {
    for await (const entry of zip.getEntriesGenerator()) {
      signal?.throwIfAborted();
      if (++count > MAX_ENTRIES) fail('测试数据 ZIP 条目不能超过 5000 个');
      const name = zipPath(entry.filename);
      if (entry.directory) continue;
      if (!safeProblemFileName(name, 'testdata') || entry.encrypted || entry.uncompressedSize > MAX_PROBLEM_FILE_BYTES
        || seen.has(name) || seen.size >= 1500) fail(`测试数据 ZIP 中的文件名、大小或数量无效：${name}`);
      seen.add(name);
      const content = await readProblemZipFile(entry, bytes => {
        extracted += bytes;
        if (extracted > availableBytes) fail('测试数据 ZIP 解压后超过题目文件上限');
      }, signal);
      if (isProblemConfigFile(name)) {
        if (configYaml !== undefined) fail('测试数据 ZIP 只能包含一个评测配置文件');
        const raw = text(content);
        configYaml = /\.ini$/i.test(name) ? problemConfigYaml(readProblemIni(raw)) : raw;
        readProblemYaml(configYaml, name);
      } else files.push({ name, content, scope: 'testdata' });
    }
    if (!seen.size) fail('测试数据 ZIP 中没有文件');
    return { files, configYaml };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof RequestParseError) throw error;
    return fail('无法打开测试数据 ZIP，请检查压缩包完整性');
  } finally { await zip.close(); }
}
