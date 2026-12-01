import { RequestParseError } from './http';
import { isProblemConfigFile, problemConfigRecord, readProblemYaml, safeProblemFileName } from './native-problem-config';
import { authoredProblem, configuredProblem, MAX_PROBLEM_BYTES, MAX_PROBLEM_FILE_BYTES, type PackagedProblem, type ProblemFile } from './native-problem-package';
import type { ProblemDraft } from './problem-authoring';
import type { JudgeAuthoringChanges } from './problem-authoring-request';

type FileMetadata = Pick<ProblemFile, 'scope' | 'name'> & { size: number };
type RevisionSource = Pick<PackagedProblem, 'content' | 'config' | 'score' | 'draft'> & { files: FileMetadata[] };
type RevisionChanges = { title: string; content?: string; draft?: ProblemDraft; files: ProblemFile[]; judge?: JudgeAuthoringChanges };
export type PriorProblemFile = { original: FileMetadata; current?: FileMetadata };

const identity = (file: Pick<FileMetadata, 'scope' | 'name'>) => `${file.scope}:${file.name}`;
const configFile = (file: Pick<FileMetadata, 'scope' | 'name'>) => file.scope === 'testdata' && isProblemConfigFile(file.name);

function renameReferences(config: Record<string, unknown>, renames: Map<string, string>) {
  if (!renames.size) return config;
  const result = { ...config };
  const file = (value: unknown) => typeof value === 'string' ? renames.get(value) ?? value : value;
  const cases = (rows: unknown) => Array.isArray(rows) ? rows.map(row => problemConfigRecord(row)
    ? { ...row, ...(row.input === undefined ? {} : { input: file(row.input) }), ...(row.output === undefined ? {} : { output: file(row.output) }) }
    : row) : rows;
  if (result.cases !== undefined) result.cases = cases(result.cases);
  if (Array.isArray(result.subtasks)) result.subtasks = result.subtasks.map(row =>
    problemConfigRecord(row) && row.cases !== undefined ? { ...row, cases: cases(row.cases) } : row);
  for (const key of ['checker', 'interactor', 'manager', 'validator']) {
    if (result[key] === undefined) continue;
    const source = result[key];
    result[key] = problemConfigRecord(source) ? { ...source, file: file(source.file) } : file(source);
  }
  for (const key of ['user_extra_files', 'judge_extra_files']) if (Array.isArray(result[key])) result[key] = result[key].map(file);
  return result;
}

/** Plan a complete immutable revision without reading unchanged file bodies. */
export function problemRevision(changes: RevisionChanges, prior?: RevisionSource) {
  const { title, draft, judge, files } = changes;
  const manualCases = judge?.manualCases ?? [];
  if (draft && judge?.configYaml !== undefined) throw new RequestParseError('请分别使用题目表单或 YAML 编辑评测内容');
  if (draft && manualCases.length) throw new RequestParseError('请使用同一种题目表单添加测评数据');
  if (!prior && !draft && judge?.configYaml === undefined) throw new RequestParseError('请填写题目和评测配置');
  const editedDraft = draft && authoredProblem(draft);
  const content = editedDraft?.content ?? changes.content ?? prior?.content;
  if (typeof content !== 'string' || !content.trim()) throw new RequestParseError('请填写题目描述');

  const copies = new Map((prior?.files ?? []).map(original => [identity(original), { original, current: original } as PriorProblemFile]));
  const names = new Map((prior?.files ?? []).map(file => [identity(file), file]));
  const uploads = new Map<string, ProblemFile>();
  const moved = new Map<string, FileMetadata>();
  const judgeRenames = new Map<string, string>();
  let changedTestData = manualCases.length > 0;
  function changeName(operation: Pick<FileMetadata, 'name' | 'scope'>) {
    if (!safeProblemFileName(operation.name, operation.scope) || configFile(operation)) {
      throw new RequestParseError('文件名无效，评测配置请在评测设置中修改');
    }
    if (operation.scope === 'testdata') changedTestData = true;
    return identity(operation);
  }
  function remove(key: string) {
    names.delete(key);
    const copy = copies.get(key);
    if (copy?.current && identity(copy.current) === key) copy.current = undefined;
  }
  function add(file: ProblemFile) {
    const key = identity(file);
    if (uploads.has(key)) throw new RequestParseError(`文件名重复：${file.name}`);
    if (file.content.byteLength > MAX_PROBLEM_FILE_BYTES) throw new RequestParseError(`文件超过 32 MiB：${file.name}`);
    remove(key);
    uploads.set(key, file);
    names.set(key, { name: file.name, scope: file.scope, size: file.content.byteLength });
  }

  for (const operation of judge?.removeFiles ?? []) {
    const key = changeName(operation);
    if (!names.has(key)) throw new RequestParseError(`找不到待删除的文件：${operation.name}`);
    remove(key);
  }
  for (const operation of judge?.renameFiles ?? []) {
    const key = changeName(operation);
    const old = names.get(key);
    if (!old) throw new RequestParseError(`找不到待重命名的文件：${operation.name}`);
    const current = { ...old, name: operation.newName };
    changeName(current);
    remove(key);
    moved.set(key, current);
    if (current.scope === 'testdata') judgeRenames.set(old.name, current.name);
  }
  const renamedTargets = new Set<string>();
  for (const [old, file] of moved) {
    const key = identity(file);
    if (names.has(key)) throw new RequestParseError(`重命名的文件已存在：${file.name}`);
    copies.get(old)!.current = file;
    names.set(key, file);
    renamedTargets.add(key);
  }
  for (const file of files) {
    if (renamedTargets.has(identity(file))) throw new RequestParseError(`文件名重复：${file.name}`);
    changeName(file);
    add(file);
  }

  const regenerate = Boolean(editedDraft) || judge?.configYaml !== undefined || changedTestData;
  if (regenerate) {
    for (const [key, file] of names) if (configFile(file)) remove(key);
    if (editedDraft && prior?.draft?.kind === 'programming') {
      for (let index = 1; index <= prior.draft.tests.length; index++) {
        for (const suffix of ['in', 'out']) {
          const key = `testdata:${index}.${suffix}`;
          if (!uploads.has(key) && !renamedTargets.has(key)) remove(key);
        }
      }
    }
    for (const file of editedDraft?.files ?? []) {
      if (!configFile(file)) {
        if (renamedTargets.has(identity(file))) throw new RequestParseError(`文件名重复：${file.name}`);
        add(file);
      }
    }
  }
  const keptDraft = draft ?? (judge?.configYaml === undefined && (!changedTestData || prior?.draft?.kind === 'objective') && prior?.draft
    ? { ...prior.draft, title } : undefined);
  if (changes.content !== undefined && !draft && keptDraft) throw new RequestParseError('请通过题目表单编辑题面');

  let result: PackagedProblem;
  if (regenerate) {
    const original = prior?.config ?? {};
    let config = judge?.configYaml !== undefined ? readProblemYaml(judge.configYaml)
      : editedDraft ? { ...editedDraft.config } : renameReferences(original, judgeRenames);
    if (draft?.kind === 'programming' && (original.type === 'default' || original.type === undefined)) {
      // Inline test edits replace cases, while retaining the existing testlib
      // choice and other configured judging settings.
      for (const [key, value] of Object.entries(original)) if (!(key in config) && key !== 'cases') config[key] = value;
      if (original.checker) {
        config.checker = original.checker;
        config.checker_type = original.checker_type;
      }
    }
    const suppliedYaml = config;
    if (manualCases.length) {
      if ((config.type ?? 'default') !== 'default') throw new RequestParseError('只有传统题可以手动添加输入与输出数据');
      const testdata = [...names.values()].filter(file => file.scope === 'testdata');
      const cases = Array.isArray(config.cases) ? config.cases : [];
      const subtasks = Array.isArray(config.subtasks) ? config.subtasks : [];
      const hasSubtaskCases = subtasks.some(group => problemConfigRecord(group) && Array.isArray(group.cases) && group.cases.length);
      const inferred = !cases.length && !hasSubtaskCases && testdata.length > 0;
      if (inferred && config.noOutputFile) {
        throw new RequestParseError('该题按文件名识别测评数据并忽略输出文件。请先在评测设置中配置已有测试点');
      }
      // Reserve numeric identifiers already used by uploaded or prior files, including inferred Hydro test cases.
      const used = new Set([...testdata, ...(prior?.files ?? [])].filter(file => file.scope === 'testdata')
        .flatMap(file => (file.name.match(/\d+/g) ?? []).map(Number)));
      const groupIds = subtasks.flatMap(group => problemConfigRecord(group) && Number.isSafeInteger(group.id) ? [Number(group.id)] : []);
      for (const groupId of groupIds) used.add(groupId);
      // N-M.in starts a separate inferred group and cannot change an existing group's scoring rule.
      let inferredGroup = 2; // Hydro assigns every ungrouped filename to group 1.
      while (inferred && used.has(inferredGroup)) inferredGroup++;
      let index = 1;
      const pairs = manualCases.map(({ input, output }) => {
        while (!inferred && used.has(index)) index++;
        const stem = inferred ? `${inferredGroup}-${index++}` : `${index++}`;
        const pair = { input: `${stem}.in`, output: `${stem}.out` };
        add({ name: pair.input, scope: 'testdata', content: Buffer.from(input) });
        add({ name: pair.output, scope: 'testdata', content: Buffer.from(output) });
        return pair;
      });
      if (cases.length) {
        config = { ...config, cases: [...cases, ...pairs] };
      } else if (hasSubtaskCases) {
        const lastId = Math.max(subtasks.length, ...groupIds);
        // A separate sum group evaluates the new cases even when an earlier max group is already complete.
        config = { ...config, subtasks: [...subtasks, { id: lastId + 1, type: 'sum', cases: pairs }] };
      } else if (!inferred && (config.cases === undefined || Array.isArray(config.cases))) {
        config = { ...config, cases: pairs };
      }
    }
    const testdata = new Set([...names.values()].filter(file => file.scope === 'testdata').map(file => file.name));
    result = configuredProblem({ title, content, config }, testdata, config === suppliedYaml ? judge?.configYaml : undefined);
    for (const file of result.files) add(file);
  } else {
    if (!prior) throw new RequestParseError('请填写题目和评测配置');
    result = { title, content, config: prior.config, score: prior.score, difficulty: 0, tags: [], files: [] };
  }
  const current = [...names.values()];
  if (current.length > 3000 || current.filter(file => file.scope === 'testdata').length > 1500
    || current.reduce((sum, file) => sum + file.size, 0) > MAX_PROBLEM_BYTES) {
    throw new RequestParseError('题目文件合计不能超过 48 MiB，测试数据最多 1500 个');
  }
  for (const file of current) {
    if (file.scope !== 'testdata') continue;
    const parts = file.name.split('/');
    for (let length = 1; length < parts.length; length++) if (names.has(`testdata:${parts.slice(0, length).join('/')}`)) {
      throw new RequestParseError(`文件与目录同名：${file.name}`);
    }
  }
  return { data: { ...result, draft: keptDraft, files: [...uploads.values()] }, copies: [...copies.values()] };
}
