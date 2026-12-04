import { useEffect, useRef } from 'react';
import styles from './ReactionAdmin.module.css';

/** Documentation only: never read or serialize actual service credentials. */
export function ReactionCcsSetupHelp({ examId }: { examId: string }) {
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (window.location.hash !== '#reaction-ccs-setup' || !details.current) return;
    details.current.open = true;
    details.current.scrollIntoView({ block: 'nearest' });
  }, [examId]);
  return <details ref={details} className={styles.ccsHelp} id="reaction-ccs-setup">
    <summary>首次使用：CCS 授权在哪里填写？</summary>
    <div className={styles.ccsHelpBody}>
      <ol>
        <li>在<a href={`/dashboard/system?from=reaction&exam=${encodeURIComponent(examId)}#contest-event-feed`}>系统设置 → NovaJudge Event Feed 凭据</a>中填写 NovaJudge 的站点根地址、全局超级管理员账号和密码。</li>
        <li>核对站点与本场考试的平台地址。协议、域名和端口都须一致。同一站点的比赛会复用这组凭据，赛事直播、大屏和 Reaction 均可读取。</li>
        <li>启动独立 Recorder 后，在本页开启 Reaction。事件来源显示“已连接”时，表示 Recorder 已成功读取本场比赛的 Event Feed。</li>
      </ol>
      <p className="muted">没有同站点的系统凭据时，服务端依次检查按考试配置的 <code>REACTION_CCS_CREDENTIALS</code> 和默认环境配置。详见仓库 <code>docs/reaction-ccs-auth.md</code>。</p>
    </div>
  </details>;
}
