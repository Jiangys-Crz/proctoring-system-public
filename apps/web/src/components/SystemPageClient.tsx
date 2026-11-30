'use client';

import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Save } from 'lucide-react';
import { api } from './api';
import { DesktopReleasePanel } from './DesktopReleasePanel';
import { LiveApiKeysPanel } from './LiveApiKeysPanel';
import { ContestEventFeedSettings } from './ContestEventFeedSettings';
import { ReactionBrandingPanel } from './ReactionBrandingPanel';
import { NativeJudgeNodesPanel } from './NativeJudgeNodesPanel';

interface ExternalLoginSettings {
  apiBase: string;
  appKey: string;
}


interface StorageSettings {
  provider: 'LOCAL' | 'S3';
  localUploadDir: string;
  s3: {
    endpoint?: string;
    region: string;
    bucket?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    forcePathStyle: boolean;
    publicBaseUrl?: string;
  };
}

const fallback: StorageSettings = {
  provider: 'LOCAL',
  localUploadDir: './uploads',
  s3: {
    region: 'auto',
    forcePathStyle: true
  }
};

const externalFallback: ExternalLoginSettings = {
  apiBase: 'https://www.example.org/api',
  appKey: ''
};

type Panel = 'external' | 'storage' | 'desktop' | 'live' | 'event-feed' | 'branding' | 'native-judge';

export function SystemPageClient() {
  const [externalSettings, setExternalSettings] = useState<ExternalLoginSettings>(externalFallback);
  const [storageSettings, setStorageSettings] = useState<StorageSettings>(fallback);
  const [openPanel, setOpenPanel] = useState<Panel | null>(null);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState('');
  const [isError, setIsError] = useState(false);

  async function loadExternalSettings() {
    setExternalSettings(await api<ExternalLoginSettings>('/api/settings/external-login'));
  }

  async function loadStorageSettings() {
    setStorageSettings(await api<StorageSettings>('/api/settings/storage'));
  }

  useEffect(() => {
    for (const load of [loadExternalSettings, loadStorageSettings]) {
      void load().catch(error => { setIsError(true); setMessage(error instanceof Error ? error.message : '系统设置加载失败'); });
    }
  }, []);

  useEffect(() => {
    const openLinkedPanel = () => {
      if (window.location.hash === '#reaction-branding') setOpenPanel('branding');
      if (window.location.hash === '#contest-event-feed') setOpenPanel('event-feed');
      if (window.location.hash === '#native-judge') setOpenPanel('native-judge');
    };
    openLinkedPanel(); window.addEventListener('hashchange', openLinkedPanel);
    return () => window.removeEventListener('hashchange', openLinkedPanel);
  }, []);

  async function saveExternalSettings() {
    setMessage('');
    setIsError(false);
    setSaving('external');
    try {
      await api('/api/settings/external-login', {
        method: 'PUT',
        body: JSON.stringify(externalSettings)
      });
      setMessage('已保存协会官网登录 API 设置');
    } catch (error) {
      setIsError(true);
      setMessage(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSaving('');
    }
  }

  async function saveStorageSettings() {
    setMessage('');
    setIsError(false);
    setSaving('storage');
    try {
      await api('/api/settings/storage', {
        method: 'PUT',
        body: JSON.stringify(storageSettings)
      });
      setMessage('已保存系统存储设置');
    } catch (error) {
      setIsError(true);
      setMessage(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSaving('');
    }
  }

  function panelHeader(panel: Panel, title: string) {
    const open = openPanel === panel;
    return (
      <button className="collapse-header" onClick={() => setOpenPanel(open ? null : panel)}>
        {open ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
        <span>{title}</span>
      </button>
    );
  }

  return (
    <div className="grid management-page">
      {message ? <div className="card" role={isError ? 'alert' : 'status'} style={{ color: isError ? '#b42318' : 'var(--accent-2)' }}>{message}</div> : null}

      <section className="card form" id="native-judge">
        {panelHeader('native-judge', '判题机管理')}
        {openPanel === 'native-judge' && <NativeJudgeNodesPanel />}
      </section>

      <section className="card form">
        {panelHeader('desktop', '客户端发布与安装包管理')}
        {openPanel === 'desktop' && <DesktopReleasePanel />}
      </section>

      <section className="card form">
        {panelHeader('live', '直播 API Key 管理')}
        {openPanel === 'live' && <LiveApiKeysPanel />}
      </section>

      <section className="card form" id="contest-event-feed">
        {panelHeader('event-feed', 'NovaJudge Event Feed 凭据')}
        {openPanel === 'event-feed' && <ContestEventFeedSettings />}
      </section>

      <section className="card form" id="reaction-branding">
        {panelHeader('branding', 'Reaction 组织徽章与默认徽章')}
        {openPanel === 'branding' && <ReactionBrandingPanel />}
      </section>

      <section className="card form">
        {panelHeader('external', '协会官网登录API管理')}
        {openPanel === 'external' ? (
          <>
            <label>
              API 基础地址
              <input value={externalSettings.apiBase} onChange={(event) => setExternalSettings({ ...externalSettings, apiBase: event.target.value })} placeholder="https://www.example.org/api" />
            </label>
            <label>
              AppKey
              <input type="password" value={externalSettings.appKey} onChange={(event) => setExternalSettings({ ...externalSettings, appKey: event.target.value })} placeholder="请输入协会官网分配的 AppKey" />
            </label>
            <button className="button" onClick={() => void saveExternalSettings()} disabled={saving === 'external'}>
              <Save size={18} />
              {saving === 'external' ? '保存中' : '保存协会官网登录API设置'}
            </button>
          </>
        ) : null}
      </section>

      <section className="card form">
        {panelHeader('storage', '存储设置')}
        {openPanel === 'storage' ? (
          <>
        <label>
          存储模式
          <select value={storageSettings.provider} onChange={(event) => setStorageSettings({ ...storageSettings, provider: event.target.value as 'LOCAL' | 'S3' })}>
            <option value="LOCAL">本机 uploads</option>
            <option value="S3">对象存储（S3 兼容）</option>
          </select>
        </label>
        <label>
          本机上传目录
          <input value={storageSettings.localUploadDir} onChange={(event) => setStorageSettings({ ...storageSettings, localUploadDir: event.target.value })} />
        </label>
        <div className="grid two">
          <label>
            S3 Endpoint
            <input value={storageSettings.s3.endpoint || ''} onChange={(event) => setStorageSettings({ ...storageSettings, s3: { ...storageSettings.s3, endpoint: event.target.value || undefined } })} />
          </label>
          <label>
            Region
            <input value={storageSettings.s3.region} onChange={(event) => setStorageSettings({ ...storageSettings, s3: { ...storageSettings.s3, region: event.target.value } })} />
          </label>
          <label>
            Bucket
            <input value={storageSettings.s3.bucket || ''} onChange={(event) => setStorageSettings({ ...storageSettings, s3: { ...storageSettings.s3, bucket: event.target.value || undefined } })} />
          </label>
          <label>
            Public Base URL
            <input value={storageSettings.s3.publicBaseUrl || ''} onChange={(event) => setStorageSettings({ ...storageSettings, s3: { ...storageSettings.s3, publicBaseUrl: event.target.value || undefined } })} />
          </label>
          <label>
            Access Key ID
            <input value={storageSettings.s3.accessKeyId || ''} onChange={(event) => setStorageSettings({ ...storageSettings, s3: { ...storageSettings.s3, accessKeyId: event.target.value || undefined } })} />
          </label>
          <label>
            Secret Access Key
            <input type="password" value={storageSettings.s3.secretAccessKey || ''} onChange={(event) => setStorageSettings({ ...storageSettings, s3: { ...storageSettings.s3, secretAccessKey: event.target.value || undefined } })} />
          </label>
        </div>
        <label>
          <span>
            <input type="checkbox" role="switch" className="settings-switch" checked={storageSettings.s3.forcePathStyle} onChange={(event) => setStorageSettings({ ...storageSettings, s3: { ...storageSettings.s3, forcePathStyle: event.target.checked } })} /> 使用 Path Style
          </span>
        </label>
        <button className="button" onClick={() => void saveStorageSettings()} disabled={saving === 'storage'}>
          <Save size={18} />
          {saving === 'storage' ? '保存中' : '保存存储设置'}
        </button>
          </>
        ) : null}
      </section>
    </div>
  );
}
