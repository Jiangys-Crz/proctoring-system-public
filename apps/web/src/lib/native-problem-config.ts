import { CORE_SCHEMA, dump, load } from 'js-yaml';
import { RequestParseError } from './http';

export const MAX_PROBLEM_CONFIG_BYTES = 1024 * 1024;
// Keep the authoring limit aligned with native-judge/judge.json.
const maxConfiguredTestCases = 500;
export const managedProblemTypes = ['default', 'interactive', 'communication', 'submit_answer', 'objective'] as const;
export const testlibPresets = new Set([
  'acmp', 'caseicmp', 'casencmp', 'casewcmp', 'dcmp', 'fcmp', 'hcmp', 'icmp', 'lcmp', 'ncmp', 'nyesno',
  'pointscmp', 'pointsinfo', 'rcmp', 'rcmp4', 'rcmp6', 'rcmp9', 'rncmp', 'uncmp', 'wcmp', 'yesno',
]);
export type NativeProblemFileScope = 'public' | 'testdata';

export function problemConfigRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function safeProblemFileName(value: string, scope: NativeProblemFileScope) {
  if (!value || Buffer.byteLength(value) > 255) return false;
  const parts = value.split('/');
  if (scope === 'public' && parts.length !== 1) return false;
  return parts.every(part => part && part !== '.' && part !== '..' && !/[\\:\u0000-\u001f\u007f]/.test(part)
    && (scope === 'public' || (!part.includes('..') && !['etags', 'lastUsage'].includes(part))));
}

export const isProblemConfigFile = (name: string) => /^config\.(?:yaml|yml|ini)$/i.test(name);

export function readProblemYaml(text: string, name = 'config.yaml') {
  if (Buffer.byteLength(text) > MAX_PROBLEM_CONFIG_BYTES) throw new RequestParseError(`${name} 超过 1 MiB`);
  try {
    const value = load(text, { schema: CORE_SCHEMA, filename: name });
    if (value === undefined || value === null) return {};
    if (!problemConfigRecord(value)) throw new RequestParseError(`${name} 必须是 YAML 对象`);
    // Bound expansion from aliases before saving the parsed object or passing it to the worker.
    let nodes = 0;
    let bytes = 0;
    function visit(node: unknown, depth: number) {
      if (++nodes > 50_000 || depth > 40) throw new RequestParseError(`${name} 的 YAML 结构过于复杂`);
      bytes += typeof node === 'string' ? Buffer.byteLength(node) : 8;
      if (bytes > MAX_PROBLEM_CONFIG_BYTES) throw new RequestParseError(`${name} 解码后的体积超过 1 MiB`);
      if (!node || typeof node !== 'object') return;
      for (const [key, child] of Object.entries(node)) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new RequestParseError(`${name} 包含不安全的键名`);
        bytes += Buffer.byteLength(key);
        visit(child, depth + 1);
      }
    }
    visit(value, 0);
    return value;
  } catch (error) {
    if (error instanceof RequestParseError) throw error;
    throw new RequestParseError(`${name} 无法解析为 YAML`);
  }
}

export function problemConfigYaml(config: Record<string, unknown>) {
  return dump(config, { schema: CORE_SCHEMA, noRefs: true, lineWidth: -1, quotingType: '"' });
}

export function readProblemIni(text: string) {
  if (Buffer.byteLength(text) > MAX_PROBLEM_CONFIG_BYTES) throw new RequestParseError('config.ini 超过 1 MiB');
  const [countValue, ...lines] = text.split(/\r?\n/);
  const count = Number(countValue.trim());
  if (!Number.isInteger(count) || count < 0 || count > lines.length || count > 1500) {
    throw new RequestParseError('config.ini 测试点数量无效');
  }
  return { subtasks: lines.slice(0, count).map(line => {
    const [input, output, time, score, memory] = line.split('|');
    if (time === undefined || score === undefined) throw new RequestParseError('config.ini 测试点格式无效');
    return {
      type: 'sum', cases: [{ input, ...(output ? { output } : {}) }], score: Number(score),
      time: `${Number(time)}s`, memory: memory && Number.isFinite(Number(memory)) ? `${Math.floor(Number(memory) / 1024)}m` : '256m',
    };
  }) };
}

export function managedProblemConfig(value: Record<string, unknown>, testdata: ReadonlySet<string>) {
  const config = { ...value };
  const type = config.type ?? 'default';
  if (!managedProblemTypes.some(candidate => candidate === type)) throw new RequestParseError('不支持该评测题型');
  if (config.redirect || config.key) throw new RequestParseError('题库评测配置不支持跨题引用或评测密钥');
  config.type = type;

  function file(name: unknown, label: string, allowEmpty = false) {
    if (allowEmpty && (name === undefined || name === '' || name === '/dev/null')) return;
    if (typeof name !== 'string' || !safeProblemFileName(name, 'testdata') || name.split('/').some(isProblemConfigFile)) {
      throw new RequestParseError(`${label}的文件名无效`);
    }
    if (!testdata.has(name)) throw new RequestParseError(`${label}引用的测试数据文件不存在：${name}`);
    // Hydro has a historical root-level basename fallback. Refuse ambiguous
    // names here so an extra file or case never selects a different file.
    const relative = name.split('/')[1];
    if (relative && testdata.has(relative)) throw new RequestParseError(`${label}引用的文件和根目录文件重名：${name}`);
  }
  function source(reference: unknown, label: string, presets = false) {
    if (typeof reference === 'string' && presets && testlibPresets.has(reference)) return;
    if (problemConfigRecord(reference)) {
      if (typeof reference.lang !== 'string' || !reference.lang || reference.lang.length > 100) {
        throw new RequestParseError(`${label}的语言无效`);
      }
      if (presets && typeof reference.file === 'string' && testlibPresets.has(reference.file)) return;
      file(reference.file, label);
    } else file(reference, label);
  }
  function limit(value: unknown, unit: 'time' | 'memory', label: string) {
    if (value === undefined) return;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return;
    const pattern = unit === 'time' ? /^(\d+(?:\.\d+)?)(?:[mu]?s)?$/ : /^(\d+(?:\.\d+)?)(?:[kmg]b?)?$/i;
    const match = typeof value === 'string' && pattern.exec(value.trim());
    if (!match || Number(match[1]) <= 0) throw new RequestParseError(`${label}无效`);
  }
  function score(value: unknown) {
    if (value !== undefined && (!Number.isInteger(value) || Number(value) < 0 || Number(value) > 100_000)) {
      throw new RequestParseError('测试点、子任务或题目分值无效');
    }
  }
  function limits(row: Record<string, unknown>) {
    limit(row.time, 'time', '时间限制');
    limit(row.memory, 'memory', '内存限制');
    score(row.score);
  }
  function cases(value: unknown) {
    if (value === undefined) return;
    if (!Array.isArray(value)) throw new RequestParseError('测试点列表格式无效');
    if (value.length > maxConfiguredTestCases) throw new RequestParseError(`显式配置的测试点不能超过 ${maxConfiguredTestCases} 个`);
    for (const row of value) {
      if (!problemConfigRecord(row)) throw new RequestParseError('测试点格式无效');
      file(row.input, '测试点输入', true);
      file(row.output, '测试点输出', true);
      limits(row);
    }
  }

  if (config.checker_type !== undefined && config.checker_type !== 'testlib' && (config.checker_type !== 'default' || config.checker)) {
    throw new RequestParseError('只允许使用 testlib 比较器');
  }
  if (type === 'default' || type === 'submit_answer') {
    if (config.checker) {
      config.checker_type = 'testlib';
      source(config.checker, 'testlib 比较器', true);
    } else {
      delete config.checker;
      delete config.checker_type;
    }
  } else {
    if (config.checker) throw new RequestParseError('该题型没有独立比较器');
    delete config.checker;
    delete config.checker_type;
  }

  if (type === 'interactive') source(config.interactor, '交互器');
  if (type === 'communication') {
    source(config.manager, '通信管理器');
    config.num_processes ??= 2;
    if (!Number.isInteger(config.num_processes) || Number(config.num_processes) < 1 || Number(config.num_processes) > 32) {
      throw new RequestParseError('通信进程数须为 1～32 的整数');
    }
  }
  if (type === 'default' && config.filename !== undefined
    && (typeof config.filename !== 'string' || !safeProblemFileName(config.filename, 'public'))) {
    throw new RequestParseError('文件读写题的文件名前缀无效');
  }
  if (type === 'submit_answer') {
    if (config.subType !== undefined && config.subType !== 'single' && config.subType !== 'multi') {
      throw new RequestParseError('提交答案模式必须为 single 或 multi');
    }
    if (config.filename !== undefined && (typeof config.filename !== 'string' || !/^[A-Za-z0-9_.#-]{1,120}$/.test(config.filename)
      || config.filename.startsWith('-') || config.filename.includes('..'))) {
      throw new RequestParseError('答案文件名格式无效，可用 # 代表测试点编号');
    }
  }
  if (type === 'objective') {
    if (config.interactor || config.manager || config.validator) throw new RequestParseError('客观题不能配置评测程序');
    const answers = config.answers;
    if (!problemConfigRecord(answers) || !Object.keys(answers).length) throw new RequestParseError('客观题须提供标准答案');
    for (const [key, answer] of Object.entries(answers)) {
      if (!/^\d+(?:-\d+)?$/.test(key)) throw new RequestParseError('客观题答案编号无效');
      if (Array.isArray(answer) && answer.length === 2 && answer[1] !== undefined
        && (typeof answer[0] === 'string' || typeof answer[0] === 'number' || typeof answer[0] === 'boolean'
          || Array.isArray(answer[0]) && answer[0].length && answer[0].every(item => typeof item === 'string'))) {
        score(answer[1]);
      } else if (problemConfigRecord(answer) && Object.keys(answer).length) {
        for (const points of Object.values(answer)) score(points);
      } else throw new RequestParseError('客观题标准答案格式无效');
    }
  } else {
    if (config.interactor && type !== 'interactive') source(config.interactor, '交互器');
    if (config.manager && type !== 'communication') source(config.manager, '通信管理器');
    if (config.validator) source(config.validator, '校验器');
  }
  for (const key of ['user_extra_files', 'judge_extra_files'] as const) {
    const extra = config[key];
    if (extra !== undefined) {
      if (!Array.isArray(extra)) throw new RequestParseError(`${key} 须为文件列表`);
      for (const name of extra) file(name, key);
    }
  }
  limits(config);
  cases(config.cases);
  if (config.subtasks !== undefined) {
    if (!Array.isArray(config.subtasks) || config.subtasks.length > maxConfiguredTestCases) throw new RequestParseError('子任务列表格式无效');
    let totalCases = 0;
    for (const row of config.subtasks) {
      if (!problemConfigRecord(row) || !Array.isArray(row.cases)) throw new RequestParseError('子任务或测试点列表格式无效');
      if (row.type !== undefined && !['min', 'max', 'sum'].some(type => row.type === type)) throw new RequestParseError('子任务计分方式无效');
      if (row.if !== undefined && (!Array.isArray(row.if) || row.if.some(id => !Number.isSafeInteger(id) || id < 1))) {
        throw new RequestParseError('子任务依赖须为正整数编号');
      }
      totalCases += row.cases.length;
      if (totalCases > maxConfiguredTestCases) throw new RequestParseError(`显式配置的测试点不能超过 ${maxConfiguredTestCases} 个`);
      limits(row);
      cases(row.cases);
    }
  }
  return config;
}
