// ContestSubmission stores Hydro judge status codes, including historical records.
const finalVerdicts: [number, string][] = [
  [1, '答案正确（AC）'],
  [2, '答案错误（WA）'],
  [3, '时间超限（TLE）'],
  [4, '内存超限（MLE）'],
  [5, '输出超限（OLE）'],
  [6, '运行错误（RE）'],
  [7, '编译错误（CE）'],
  [8, '系统错误（SE）'],
  [31, '格式错误（PE）'],
  [9, '评测已取消'],
  [30, '成绩已取消'],
  [10, '未知错误'],
  [11, '被挑战成功'],
  [32, '挑战成功'],
  [33, '挑战失败'],
];

export const submissionVerdictOptions = [
  ...finalVerdicts.map(([code, label]) => ({ value: String(code), label, statuses: [code] })),
  { value: 'pending', label: '等待或评测中', statuses: [0, 20, 21, 22] },
];
