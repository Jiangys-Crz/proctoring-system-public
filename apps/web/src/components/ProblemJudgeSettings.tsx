'use client';

import { Plus, Trash2, Upload } from 'lucide-react';
import { CORE_SCHEMA, dump, load } from 'js-yaml';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { type AuthoringFile, type AuthoringFileChanges, authoringVisibleFiles } from './ProblemAuthoringFiles';
import styles from './ProblemCreateDialog.module.css';

export const judgeModes = {
  default: '传统题',
  interactive: '交互题',
  communication: '通信题',
  submit_answer: '提交答案题',
  objective: '客观题',
};
export type JudgeMode = keyof typeof judgeModes;
type Config = Record<string, unknown>;
const presets = [
  ['acmp', '比较一个实数，绝对误差允许 1.5×10⁻⁶。'],
  ['caseicmp', '按 Case 1:、Case 2: 等编号分组，每组比较一个 64 位有符号整数。'],
  ['casencmp', '按 Case 1:、Case 2: 等编号分组，每组按顺序比较 64 位有符号整数。'],
  ['casewcmp', '按 Case 1:、Case 2: 等编号分组，每组按顺序比较以空白分隔的词。'],
  ['dcmp', '比较一个实数，绝对或相对误差允许 10⁻⁶。'],
  ['fcmp', '逐行比较整行文本，行内空格也参与比较。'],
  ['hcmp', '比较一个任意长度的有符号整数。'],
  ['icmp', '比较一个 32 位有符号整数。'],
  ['lcmp', '逐行按空白分词，比较每行的词及其顺序。'],
  ['ncmp', '按顺序比较 64 位有符号整数，数量也须相同。'],
  ['nyesno', '按顺序比较多个 YES 或 NO，忽略大小写。'],
  ['pointscmp', '示例比较器，使用两个实数的绝对差作为评分输出。'],
  ['pointsinfo', '示例比较器，记录选手值、标准值和绝对误差。'],
  ['rcmp', '比较一个实数，绝对误差允许 1.5×10⁻⁶。'],
  ['rcmp4', '按顺序比较实数，每项允许 10⁻⁴ 的绝对或相对误差。'],
  ['rcmp6', '按顺序比较实数，每项允许 10⁻⁶ 的绝对或相对误差。'],
  ['rcmp9', '按顺序比较实数，每项允许 10⁻⁹ 的绝对或相对误差。'],
  ['rncmp', '按顺序比较实数，每项允许 1.5×10⁻⁵ 的绝对误差。'],
  ['uncmp', '比较 64 位有符号整数，允许重新排序，重复次数仍须相同。'],
  ['wcmp', '按空白分词，比较所有词的内容和顺序，换行和空白数量不影响结果。'],
  ['yesno', '比较一个 YES 或 NO，忽略大小写。'],
] as const;
const standardCheckerLabel = '标准比较（testlib）';
const customCheckerLabel = '自定义 testlib 源文件';
const standardCheckerMethod = '逐行比较，忽略行尾的空格、制表符和回车，允许最后一行省略换行。';
const customCheckerMethod = '由所选 testlib 源文件决定比较规则，适用于有多个有效答案或需要自定计分的题目。';
const object = (value: unknown): Config | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Config : undefined;
const string = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const list = (value: unknown) => Array.isArray(value) ? value : [];
const csv = (value: string) => [...new Set(value.split(/[,，]/).map(item => item.trim()).filter(Boolean))];
const modeOf = (value: unknown): JudgeMode | undefined => typeof value === 'string' && Object.hasOwn(judgeModes, value) ? value as JudgeMode : undefined;

export function initialJudgeYaml(type: JudgeMode) {
  const common: Config = { type };
  if (type !== 'objective' && type !== 'submit_answer') Object.assign(common, { time: '1000ms', memory: '256m' });
  if (type === 'submit_answer') common.subType = 'single';
  if (type === 'communication') common.num_processes = 2;
  if (type === 'objective') common.answers = {};
  return serialize(common);
}

function serialize(value: Config) {
  return dump(value, { schema: CORE_SCHEMA, lineWidth: -1, skipInvalid: false });
}

function decode(value: string): Config {
  const parsed: unknown = load(value, { schema: CORE_SCHEMA });
  if (parsed === undefined || parsed === null) return {};
  const config = object(parsed);
  if (!config) throw new Error('config.yaml 须为 YAML 对象');
  return config;
}

export function judgeModeOfYaml(value: string): JudgeMode | undefined {
  try { return modeOf(decode(value).type ?? 'default'); }
  catch { return undefined; }
}

export function judgeYamlIssue(value: string) {
  if (new TextEncoder().encode(value).length > 1024 * 1024) return 'config.yaml 不能超过 1 MiB';
  try {
    const config = decode(value);
    const mode = modeOf(config.type ?? 'default');
    if (!mode) return '请选择传统题、交互题、通信题、提交答案题或客观题';
    if (config.checker_type !== undefined && config.checker_type !== 'testlib'
      && (config.checker_type !== 'default' || config.checker)) return '比较器只能使用 testlib';
    if (object(config.checker) && !string(object(config.checker)?.file)) return '请选择 testlib 比较器源文件';
    if (mode === 'interactive' && !string(object(config.interactor)?.file ?? config.interactor)) return '请选择交互器文件';
    if (mode === 'communication' && !string(object(config.manager)?.file ?? config.manager)) return '请选择通信管理器文件';
    return '';
  } catch (error) { return error instanceof Error ? error.message : 'config.yaml 无法解析'; }
}

function replace(config: Config, updates: Config) {
  const next = { ...config };
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined || value === '' || Array.isArray(value) && !value.length) delete next[key];
    else next[key] = value;
  }
  return next;
}

function FileField({ label, field, files, listId, onChange }: {
  label: string; field: unknown; files: string[]; listId: string; onChange: (value: unknown) => void;
}) {
  const source = object(field);
  const file = string(source?.file ?? field);
  const language = string(source?.lang);
  return <div className={styles.judgeFileFields}>
    <label className={styles.field}>{label}
      <input value={file} list={listId} placeholder={files.length ? '选择测试数据中的文件' : '先在文件管理中上传源文件'} onChange={event => {
        const name = event.target.value;
        onChange(name && language ? { file: name, lang: language } : name);
      }} />
    </label>
    <label className={styles.field}>编译语言
      <input value={language} disabled={!file} placeholder="自动识别" onChange={event => onChange(event.target.value ? { file, lang: event.target.value } : file)} />
    </label>
  </div>;
}

function StringListField({ label, value, placeholder, onChange }: {
  label: string; value: unknown; placeholder: string; onChange: (value: string[]) => void;
}) {
  const normalized = list(value).join(', ');
  const [text, setText] = useState(normalized);
  const active = useRef(false);
  useEffect(() => { if (!active.current) setText(normalized); }, [normalized]);
  return <label className={styles.field}>{label}<input placeholder={placeholder} value={text}
    onFocus={() => { active.current = true; }} onBlur={() => { active.current = false; setText(normalized); }}
    onChange={event => { setText(event.target.value); onChange(csv(event.target.value)); }} /></label>;
}

function TestCases({ values, listId, onChange }: { values: unknown[]; listId: string; onChange: (cases: unknown[]) => void }) {
  const items = values.map(value => object(value));
  if (items.some(value => !value)) return <p className={styles.fieldError}>请在 config.yaml 中修正测试点格式。</p>;
  function update(index: number, key: string, value: unknown) {
    const current = items[index];
    if (current) onChange(values.map((row, offset) => offset === index ? replace(current, { [key]: value }) : row));
  }
  return <div className={styles.cases}>
    {items.map((test, i) => test ? <div className={styles.caseRow} key={i}>
      <label className={styles.field}>输入文件<input value={string(test.input)} onChange={event => update(i, 'input', event.target.value)} list={listId} /></label>
      <label className={styles.field}>答案文件<input value={string(test.output)} onChange={event => update(i, 'output', event.target.value)} list={listId} /></label>
      <label className={styles.field}>分值<input type="number" min={0} max={100} value={string(test.score)}
        onChange={event => update(i, 'score', event.target.value === '' ? undefined : Number(event.target.value))} /></label>
      <button type="button" className="icon-button" aria-label={`删除测试点 ${i + 1}`} onClick={() => onChange(values.filter((_, offset) => offset !== i))}><Trash2 size={16} /></button>
    </div> : null)}
    <button type="button" className="button secondary" disabled={items.length >= 200}
      onClick={() => onChange([...values, {}])}><Plus size={15} />添加测试点</button>
  </div>;
}

function TestGroups({ config, listId, onChange }: { config: Config; listId: string; onChange: (updates: Config) => void }) {
  const subtasks = list(config.subtasks);
  const cases = list(config.cases);
  const sections = subtasks.map(object);
  function update(index: number, patch: Config) {
    const section = sections[index];
    if (section) onChange({ subtasks: subtasks.map((group, i) => i === index ? replace(section, patch) : group) });
  }
  return <details className={styles.configDetails}>
    <summary>测试点与子任务</summary>
    <p className={styles.note}>可以直接配置测试点，也可以按子任务分组。均未设置时，评测从测试数据文件名识别测试点。</p>
    {cases.length && subtasks.length ? <p className={styles.fieldError}>当前同时包含 cases 与 subtasks，请在 config.yaml 中确认要使用的配置。</p> : null}
    {!subtasks.length ? <TestCases values={cases} listId={listId} onChange={value => onChange({ cases: value })} /> : null}
    {sections.map((section, i) => !section ? <p key={i} className={styles.fieldError}>请在 config.yaml 中修正子任务 {i + 1} 的格式。</p> : <div className={styles.subtask} key={i}>
      <div className={styles.itemHeader}><strong>子任务 {string(section.id) || i + 1}</strong><button type="button" className="icon-button"
        aria-label={`删除子任务 ${i + 1}`} onClick={() => onChange({ subtasks: subtasks.filter((_, offset) => offset !== i) })}><Trash2 size={16} /></button></div>
      <div className={styles.judgeFields}>
        <label className={styles.field}>计分方式<select value={string(section.type) || 'min'} onChange={event => update(i, { type: event.target.value })}>
          <option value="min">最低分</option><option value="max">最高分</option><option value="sum">求和</option>
        </select></label>
        <label className={styles.field}>分值<input type="number" min={1} max={100} value={string(section.score)} onChange={event => update(i, { score: event.target.value === '' ? undefined : Number(event.target.value) })} /></label>
        <label className={styles.field}>时间限制<input value={string(section.time)} placeholder="沿用题目限制" onChange={event => update(i, { time: event.target.value })} /></label>
        <label className={styles.field}>内存限制<input value={string(section.memory)} placeholder="沿用题目限制" onChange={event => update(i, { memory: event.target.value })} /></label>
        <StringListField label="依赖子任务" value={section.if} placeholder="多个子任务编号以逗号分隔"
          onChange={ids => update(i, { if: ids.filter(id => /^[1-9]\d*$/.test(id)).map(Number).filter(Number.isSafeInteger) })} />
      </div>
      <TestCases values={list(section.cases)} listId={listId} onChange={value => update(i, { cases: value })} />
    </div>)}
    <button type="button" className="button secondary" disabled={!!cases.length || subtasks.length >= 200} onClick={() => {
      const identifiers = sections.flatMap(section => Number.isSafeInteger(section?.id) ? [Number(section?.id)] : []);
      onChange({ subtasks: [...subtasks, { id: Math.max(0, ...identifiers) + 1, type: 'min', score: 10 }] });
    }}><Plus size={15} />添加子任务</button>
  </details>;
}

export function ProblemJudgeSettings({ configYaml, files, fileChanges, onChange, disabled, structured, onEnableYaml }: {
  configYaml: string; files: readonly AuthoringFile[]; fileChanges: AuthoringFileChanges;
  onChange: (yaml: string) => void; disabled?: boolean; structured?: boolean;
  onEnableYaml?: () => void;
}) {
  const listId = useId();
  const modePickerId = useId();
  const checkerMethodId = useId();
  const yamlPicker = useRef<HTMLInputElement>(null);
  const yamlRead = useRef(0);
  const [yamlError, setYamlError] = useState('');
  const decoded = useMemo(() => {
    try { return { config: decode(configYaml) }; }
    catch { return { error: '配置不是有效的 YAML 对象。修正 config.yaml 后可继续使用表单。' }; }
  }, [configYaml]);
  const config = decoded.config;
  const mode = config && modeOf(config.type ?? 'default');
  const testdata = authoringVisibleFiles(files, fileChanges).filter(file => file.scope === 'testdata').map(file => file.name);
  const change = (updates: Config) => { if (config) onChange(serialize(replace(config, updates))); };
  const updateMode = (next: JudgeMode) => {
    if (!config || mode === next) return;
    const { type, ...defaults } = decode(initialJudgeYaml(next));
    const clean = Object.fromEntries(Object.entries(config).filter(([key]) => !['type', 'interactor', 'manager', 'checker', 'checker_type', 'num_processes', 'subType', 'answers', 'filename'].includes(key)));
    for (const [key, value] of Object.entries(defaults)) if (!(key in clean)) clean[key] = value;
    onChange(serialize({ type, ...clean }));
  };
  const checkerName = string(object(config?.checker)?.file ?? config?.checker);
  const preset = presets.find(([name]) => name === checkerName);
  const customChecker = !preset && Boolean(checkerName || object(config?.checker));
  const checkerMethod = preset?.[1] ?? (customChecker ? customCheckerMethod : standardCheckerMethod);
  const canCompare = mode === 'default' || mode === 'submit_answer';
  return <section id="problem-judge" tabIndex={-1} className={styles.manageSection} aria-label="评测设置">
    <div className={styles.itemHeader}><h3>评测设置</h3>{structured
      ? onEnableYaml && <button type="button" className="button secondary" disabled={disabled} onClick={onEnableYaml}>改用 Hydro YAML</button>
      : <div>
        <input ref={yamlPicker} type="file" hidden aria-label="选择配置文件" accept=".yaml,.yml" disabled={disabled} onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!file) return;
          setYamlError('');
          const attempt = ++yamlRead.current;
          if (file.size > 1024 * 1024) { setYamlError('config.yaml 不能超过 1 MiB'); return; }
          void file.arrayBuffer().then(bytes => {
            if (attempt === yamlRead.current) onChange(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
          }).catch(() => { if (attempt === yamlRead.current) setYamlError('无法读取 config.yaml，请检查 UTF-8 编码'); });
        }} />
        <button type="button" className="button secondary" disabled={disabled} onClick={() => yamlPicker.current?.click()}><Upload size={15} />导入 config.yaml</button>
      </div>}</div>
    {yamlError ? <p className={styles.fieldError} role="alert">{yamlError}</p> : null}
    {structured ? <p className={styles.note}>评测配置根据当前编辑的题目内容生成。</p> : null}
    {structured && canCompare && configYaml.trim() ? <p className={styles.note}>
      <strong>{preset?.[0] ?? (customChecker ? customCheckerLabel : standardCheckerLabel)}</strong>。{checkerMethod}
    </p> : null}
    {!structured && config ? <>
      <datalist id={listId}>{testdata.map(name => <option value={name} key={name} />)}</datalist>
      <div className={styles.judgeFields}>
        <label className={styles.field} htmlFor={modePickerId}>题目类型<select id={modePickerId} value={mode ?? ''} onChange={event => updateMode(event.target.value as JudgeMode)}>
          {!mode ? <option value="">选择题目类型</option> : null}
          {(Object.keys(judgeModes) as JudgeMode[]).map(item => <option key={item} value={item}>{judgeModes[item]}</option>)}
        </select></label>
        {mode && mode !== 'objective' && mode !== 'submit_answer' ? <>
          <label className={styles.field}>时间限制<input value={string(config.time)} placeholder="1000ms" onChange={event => change({ time: event.target.value })} /></label>
          <label className={styles.field}>内存限制<input value={string(config.memory)} placeholder="256m" onChange={event => change({ memory: event.target.value })} /></label>
        </> : null}
        {mode === 'communication' ? <label className={styles.field}>选手进程数<input type="number" min={1} max={5} value={string(config.num_processes) || '2'}
          onChange={event => change({ num_processes: event.target.value === '' ? undefined : Number(event.target.value) })} /></label> : null}
        {mode === 'submit_answer' ? <>
          <label className={styles.field}>提交方式<select value={config.subType === 'multi' ? 'multi' : 'single'} onChange={event => change({
            subType: event.target.value, filename: event.target.value === 'multi' ? config.filename || '#.txt' : undefined,
          })}><option value="single">单文件或正文</option><option value="multi">多文件 ZIP</option></select></label>
          {config.subType === 'multi' ? <label className={styles.field}>答案文件名模板<input value={string(config.filename)} placeholder="#.txt"
            onChange={event => change({ filename: event.target.value })} /><small># 会替换为测试点编号。</small></label> : null}
        </> : null}
      </div>
      {canCompare ? <div className={styles.judgeFields}>
        <label className={styles.field}>testlib 比较器<select aria-label="testlib 比较器" aria-describedby={checkerMethodId}
          value={customChecker ? 'custom' : preset?.[0] ?? 'standard'} onChange={event =>
          change({ checker_type: event.target.value === 'standard' ? undefined : 'testlib',
            checker: event.target.value === 'custom' ? { file: '', lang: 'auto' } : event.target.value === 'standard' ? undefined : event.target.value })}>
          <option value="standard">{standardCheckerLabel}</option>
          {presets.map(([name]) => <option value={name} key={name}>{name === 'wcmp' ? 'wcmp · 按词比较' : name}</option>)}
          <option value="custom">{customCheckerLabel}</option>
        </select><small id={checkerMethodId}>{checkerMethod}</small></label>
        {customChecker ? <FileField label="比较器源文件" field={config.checker} files={testdata} listId={listId}
          onChange={checker => change({ checker_type: 'testlib', checker: checker || { file: '', lang: 'auto' } })} /> : null}
      </div> : null}
      {mode === 'interactive' || mode === 'communication' ? <FileField
        label={mode === 'interactive' ? 'testlib 交互器' : '通信管理器'} field={mode === 'interactive' ? config.interactor : config.manager}
        files={testdata} listId={listId} onChange={field => change({ [mode === 'interactive' ? 'interactor' : 'manager']: field })} /> : null}
      {mode && mode !== 'objective' ? <TestGroups config={config} listId={listId} onChange={change} /> : null}
      {mode === 'objective' ? <p className={styles.note}>使用 Hydro 的 answers 配置小题标准答案与分值，编号须和题面的作答控件一致。</p> : null}
    </> : null}
    {decoded.error ? <p className={styles.fieldError} role="alert">{decoded.error}</p> : null}
    {config?.checker_type !== undefined && config.checker_type !== 'testlib' && (config.checker_type !== 'default' || config.checker) && !structured
      ? <p className={styles.fieldError} role="alert">比较器只能使用 testlib。请选择一个 testlib 比较器或修改 config.yaml。</p> : null}
    {!structured || configYaml ? <details className={styles.configDetails} open={decoded.error ? true : undefined}>
      <summary>config.yaml</summary>
      <label className={styles.field}><span>Hydro YAML 配置</span><textarea value={configYaml} disabled={disabled} readOnly={structured}
        rows={13} spellCheck={false} maxLength={1024 * 1024} className={styles.yamlEditor} onChange={event => onChange(event.target.value)} /></label>
    </details> : null}
  </section>;
}
