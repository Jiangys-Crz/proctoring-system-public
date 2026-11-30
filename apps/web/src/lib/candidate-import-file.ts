import { isBrowserExam, type ContestType, type ExamPlatform, type TeamAccountMode } from '@cwnupaa/proctor-shared';
import { participationOptions } from '@cwnupaa/proctor-shared/leaderboard';
import { candidateCredentialHeaders, parseCandidateCsv, parseCsvRecords } from './candidate-import';

type CandidateImportFormat = { platform: ExamPlatform; contestType: ContestType };

export function candidateImportTemplateRows(exam: CandidateImportFormat & { contestRule: string; teamAccountMode: TeamAccountMode }) {
  const [[account], [password]] = candidateCredentialHeaders(exam.platform);
  const group = participationOptions(exam.contestRule)[0]?.label || '';
  const headers = ['姓名', account, password, '考室', '座位号', '组别', '学校', '学院', '年级', '学号', '是否排名', '专业', '班级'];
  const first = ['张三', '1001', 'pass001', '', 'A01', group, '西华师范大学', '计算机学院', '2026', '20260001', '是', '', ''];
  const rows = [headers, first];
  if (exam.contestType === 'TEAM') {
    headers.push('队伍名称', '成员次序');
    first.push('一队', '1');
    if (isBrowserExam(exam.platform)) {
      const shared = exam.teamAccountMode === 'TEAM_ACCOUNT';
      rows.push(['李四', shared ? '' : '1002', shared ? '' : 'pass002', '', shared ? '' : 'A02', group, '西华师范大学', '计算机学院', '2026', '20260002', '是', '', '', '一队', '2']);
    }
  }
  return rows;
}

/** Read the same CSV representation used by candidate imports, preserving displayed IDs. */
export async function readCandidateImportFile(file: Pick<File, 'name' | 'text' | 'arrayBuffer'>, format?: CandidateImportFormat) {
  let text: string;
  if (/\.csv$/i.test(file.name)) {
    text = await file.text();
  } else {
    const XLSX = await import('xlsx');
    const book = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const sheet = book.Sheets[book.SheetNames[0]];
    if (!sheet) throw new Error('文件中没有工作表，请使用考生导入模板');
    // Formatted text preserves exam/student numbers such as 0001.
    text = XLSX.utils.sheet_to_csv(sheet, { blankrows: false });
  }
  text = text.replace(/^\uFEFF/, '');
  const headers = parseCsvRecords(text)[0] || [];
  const required = [
    ...candidateCredentialHeaders(format?.platform),
    ['座位号', 'seatNo'],
    ...(format?.contestType === 'TEAM' && isBrowserExam(format.platform) ? [['队伍名称', 'teamName']] : [])
  ];
  const missing = required.filter(names => !names.some(name => headers.includes(name)));
  if (missing.length) throw new Error(`表头缺少${missing.map(names => `“${names[0]}”`).join('、')}，请使用考生导入模板`);
  const rows = parseCandidateCsv(text, format?.platform);
  if (!rows.length) throw new Error('文件中没有考生数据，请在模板表头下填写考生信息');
  return { text, rows };
}
