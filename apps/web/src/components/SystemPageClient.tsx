'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { ChevronRight, Save } from 'lucide-react';
import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { DashboardBackLink } from './DashboardBackLink';
import { sections, selectSystemSection, systemReturnLink, useSystemSection, type Section } from './system-settings-sections';
import type { ExternalLoginSettings, StorageSettings } from '@/lib/settings';
import { api } from './api';
import { LiveApiKeysPanel } from './LiveApiKeysPanel';
import styles from './SystemPageClient.module.css';

const panelLoading = () => <p className="muted" role="status">正在加载设置…</p>;
const AiInterfaceSettings = dynamic(() => import('./AiInterfaceSettings').then(module => module.AiInterfaceSettings), { loading: panelLoading });
const DesktopReleasePanel = dynamic(() => import('./DesktopReleasePanel').then(module => module.DesktopReleasePanel), { loading: panelLoading });
const ContestEventFeedSettings = dynamic(() => import('./ContestEventFeedSettings').then(module => module.ContestEventFeedSettings), { loading: panelLoading });
const ReactionBrandingPanel = dynamic(() => import('./ReactionBrandingPanel').then(module => module.ReactionBrandingPanel), { loading: panelLoading });
const NativeJudgeNodesPanel = dynamic(() => import('./NativeJudgeNodesPanel').then(module => module.NativeJudgeNodesPanel), { loading: panelLoading });

type Notice = { text: string; error?: boolean };

function useEditableSetting<T>(endpoint: string, active: boolean) {
  const [value, setValue] = useState<T | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const loaded = value !== null;

  useEffect(() => {
    if (!active || loaded) return;
    const controller = new AbortController();
    setNotice(null);
    void api<T>(endpoint, { cache: 'no-store', signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setValue(data);
    }).catch(error => {
      if (!controller.signal.aborted) setNotice({ text: error instanceof Error ? error.message : '读取设置失败', error: true });
    });
    return () => controller.abort();
  }, [endpoint, active, loaded, attempt]);

  async function save() {
    if (!value || saving) return;
    setSaving(true);
    setNotice(null);
    try {
      await api(endpoint, { method: 'PUT', body: JSON.stringify(value) });
      setNotice({ text: '设置已保存。' });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : '保存失败', error: true });
    } finally {
      setSaving(false);
    }
  }

  return { value, setValue, saving, notice, save, retry: () => setAttempt(previous => previous + 1) };
}

function SettingsForm({ loaded, saving, notice, save, retry, children }: {
  loaded: boolean; saving: boolean; notice: Notice | null; save: () => Promise<void>; retry: () => void; children: ReactNode;
}) {
  return <form className={styles.settingsForm} onSubmit={event => { event.preventDefault(); void save(); }}>
    {notice && <p className={styles.notice} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
    {loaded ? <fieldset className={styles.fields} disabled={saving}>
      {children}
      <div><button className="button" type="submit"><Save size={16} />{saving ? '保存中…' : '保存设置'}</button></div>
    </fieldset> : notice?.error ? <div><button className="button secondary" type="button" onClick={retry}>重新读取</button></div>
      : <p className="muted" role="status">正在读取设置…</p>}
  </form>;
}

export function SystemPageClient() {
  const params = useSearchParams();
  const back = systemReturnLink(params?.get('from') ?? null, params?.get('exam') ?? null);
  const active = useSystemSection();
  const current = sections.find(section => section.id === active);
  const external = useEditableSetting<ExternalLoginSettings>('/api/settings/external-login', active === 'external-login');
  const storage = useEditableSetting<StorageSettings>('/api/settings/storage', active === 'storage');
  const auth = external.value;
  const config = storage.value;

  return <div className={`management-page ${styles.page}`}>
    {back && <DashboardBackLink href={back.href}>{back.label}</DashboardBackLink>}
    <h1 className={styles.title}>系统设置</h1>
    <div className={styles.layout}>
      <nav className={styles.navigation} aria-label="系统设置分类">
        {sections.map(({ id, title, icon: Icon }) => <button key={id} type="button" aria-current={active === id ? 'page' : undefined}
          className={styles.navItem} onClick={() => selectSystemSection(id)}>
          <Icon size={18} aria-hidden="true" /><span>{title}</span><ChevronRight size={15} aria-hidden="true" className={styles.chevron} />
        </button>)}
        <select aria-label="选择系统设置分类" className={styles.mobileNav} value={active ?? 'live-api-keys'} onChange={event => selectSystemSection(event.target.value as Section)}>
          {sections.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
        </select>
      </nav>
      <section key={active} id={active ?? undefined} aria-label={current?.title} aria-busy={!active} tabIndex={0} className={styles.content}>
        {!active && <p className="muted">正在读取设置…</p>}
        {current && active !== 'live-api-keys' && active !== 'organizations' && <h2 className={styles.panelTitle}>{current.title}</h2>}
        {active === 'live-api-keys' && <LiveApiKeysPanel />}
        {active === 'organizations' && <ReactionBrandingPanel />}
        {active === 'ai-interface' && <AiInterfaceSettings />}
        {active === 'native-judge' && <NativeJudgeNodesPanel />}
        {active === 'desktop-releases' && <div className="form"><DesktopReleasePanel /></div>}
        {active === 'contest-event-feed' && <ContestEventFeedSettings />}
        {active === 'external-login' && <SettingsForm {...external} loaded={Boolean(auth)}>
          {auth && <div className={styles.fieldGrid}>
            <label>API 基础地址<input value={auth.apiBase} onChange={event => external.setValue({ ...auth, apiBase: event.target.value })} placeholder="https://www.example.org/api" /></label>
            <label>AppKey<input type="password" value={auth.appKey} onChange={event => external.setValue({ ...auth, appKey: event.target.value })} placeholder="请输入协会官网分配的 AppKey" /></label>
          </div>}
        </SettingsForm>}
        {active === 'storage' && <SettingsForm {...storage} loaded={Boolean(config)}>
          {config && <>
            <div className={styles.fieldGrid}>
              <label>存储模式<select value={config.provider} onChange={event => storage.setValue({ ...config, provider: event.target.value as StorageSettings['provider'] })}>
                <option value="LOCAL">本机 uploads</option><option value="S3">对象存储（S3 兼容）</option>
              </select></label>
              <label>本机上传目录<input value={config.localUploadDir} onChange={event => storage.setValue({ ...config, localUploadDir: event.target.value })} /></label>
            </div>
            <fieldset className={styles.s3}>
              <legend>S3 对象存储</legend>
              <div className={styles.fieldGrid}>
                <label>S3 Endpoint<input value={config.s3.endpoint || ''} onChange={event => storage.setValue({ ...config, s3: { ...config.s3, endpoint: event.target.value || undefined } })} /></label>
                <label>Region<input value={config.s3.region} onChange={event => storage.setValue({ ...config, s3: { ...config.s3, region: event.target.value } })} /></label>
                <label>Bucket<input value={config.s3.bucket || ''} onChange={event => storage.setValue({ ...config, s3: { ...config.s3, bucket: event.target.value || undefined } })} /></label>
                <label>Public Base URL<input value={config.s3.publicBaseUrl || ''} onChange={event => storage.setValue({ ...config, s3: { ...config.s3, publicBaseUrl: event.target.value || undefined } })} /></label>
                <label>Access Key ID<input value={config.s3.accessKeyId || ''} onChange={event => storage.setValue({ ...config, s3: { ...config.s3, accessKeyId: event.target.value || undefined } })} /></label>
                <label>Secret Access Key<input type="password" value={config.s3.secretAccessKey || ''} onChange={event => storage.setValue({ ...config, s3: { ...config.s3, secretAccessKey: event.target.value || undefined } })} /></label>
              </div>
              <label className={styles.switchLabel}><input type="checkbox" role="switch" className="settings-switch" checked={config.s3.forcePathStyle} onChange={event => storage.setValue({ ...config, s3: { ...config.s3, forcePathStyle: event.target.checked } })} />使用 Path Style</label>
            </fieldset>
          </>}
        </SettingsForm>}
      </section>
    </div>
  </div>;
}
