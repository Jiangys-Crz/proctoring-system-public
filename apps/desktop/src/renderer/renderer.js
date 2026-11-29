const $ = (id) => document.getElementById(id);

const state = {
  clientUpdate: { phase: 'checking', required: true },
  serverUrl: window.PROCTOR_DEFAULT_SERVER_URL || 'http://localhost:4031',
  desktopInfo: null,
  pairCode: '',
  pairPollToken: '',
  pairPollContext: null,
  sessionServerOrigin: '',
  serverClock: null,
  recoveryPayload: undefined,
  sessionRevoked: false,
  loginContextVersion: 0,
  loginResetting: false,
  loginResetPromise: null,
  sessionToken: '',
  session: null,
  loginRequest: null,
  exam: null,
  candidate: null,
  requirements: null,
  cameraStream: null,
  screenStream: null,
  baselineFingerprint: '',
  heartbeatTimer: 0,
  pairTimer: 0,
  clockTimer: 0,
  startPromptKey: '',
  startingExamSession: null,
  uploadFlushTimer: 0,
  uploadFlushBusy: false,
  uploadFlushRetryAt: 0,
  uploadFlushFailures: 0,
  uploadFallback: new Map(),
  uploadRecent: new Map(),
  uploadRetryAt: new Map(),
  recordingSaves: new Set(),
  recordingBuffers: new Map(),
  mediaStateTimer: 0,
  mediaStateRequestId: 0,
  mediaStateRequest: null,
  mobileReconnectPairCode: '',
  mobileReconnectPairExpiresAt: 0,
  mobileReconnectQrGenerating: false,
  mobileReconnectQrContext: null,
  liveFrameTimer: 0,
  reconnectTimer: 0,
  reconnectAttempts: 0,
  connectionStatusTimer: 0,
  networkOfflineSince: 0,
  heartbeatBusy: false,
  heartbeatRetryAt: 0,
  pairPollBusy: false,
  testDisconnecting: false,
  monitoringStarting: false,
  monitoringSessionId: '',
  monitoringGeneration: 0,
  capturePending: {},
  heartbeatSnapshot: null,
  heartbeatSnapshotRequest: null,
  heartbeatSnapshotSchedule: null,
  heartbeatSnapshotFreshness: null,
  peripheralSnapshot: null,
  peripheralSnapshotRequest: null,
  peripheralSnapshotSchedule: null,
  usbEventSnapshot: null,
  usbEventRequest: null,
  peripheralUnlockObserved: null,
  reactionClockRequest: null,
  securityAlertObservation: null,
  alertFlushRequest: null,
  captureRecoveryTimer: 0,
  captureRecoveryBusy: false,
  captureRecoveryRetries: 0,
  screenCaptureRetryAt: 0,
  screenCaptureProbe: null,
  mediaProbeResults: {},
  mediaProbeRequests: new Map(),
  permissionRefreshRequest: null,
  permissionCardsRequest: null,
  permissionSnapshot: null,
  verifiedSystemStatus: null,
  networkAccessProbe: null,
  serverCheckRequestId: 0,
  serverCheckPending: null,
  systemReady: false,
  allPermissionsGranted: false,
  credentialMaterials: false,
  mediaReady: false,
  loginStepReached: false,
  loginMethod: 'qr',
  liveFrameBusy: {},
  mediaRecorders: [],
  whipPublishers: new Map(),
  whipReconnectTimers: new Map(),
  whipStartingChannels: new Set(),
  whipAttempts: new Map(),
  rtmpStreaming: false,
  rtmpStreamingChannels: new Set(),
  rtmpStreamingSessionId: '',
  rtmpFps: {},
  rtmpWriteFailures: {},
  contestPageLoading: false,
  contestPageLoaded: false,
  contestPageRetryAt: 0,
  contestPageFailures: 0,
  contestFailureGeneration: -1,
  ojLoginRetryId: '',
  contestLoadGeneration: 0,
  nativeContestScope: '',
  nativeBrowserPolicy: '',
  browserLogin: null,
  browserTabs: [],
  closedBrowserTabs: [],
  activeBrowserTab: null,
  finishedScreenVisible: false,
  browserZoomFactor: 1,
  monitorPreviewHidden: false,
  monitorPreviewRestoreSide: 'right',
  monitorPreviewRestoreDragged: false,
};

window.proctorDesktopMicrophone = window.createProctorMicrophoneCapture?.({
  onReady: () => {
    if (!state.session || state.finishedScreenVisible) return;
    const changed = window.proctorDesktopMicrophone.attach(state.screenStream);
    if (changed && !state.monitoringStarting) {
      const sessionId = state.session.id, generation = state.monitoringGeneration;
      for (const recorder of state.mediaRecorders.filter(item => item.channel === 'DESKTOP_SCREEN')) trackRecordingSave(recorder.stop());
      state.mediaRecorders = state.mediaRecorders.filter(item => item.channel !== 'DESKTOP_SCREEN');
      void stopWhipChannel('DESKTOP_SCREEN').then(() => {
        if (!state.finishedScreenVisible && state.session?.id === sessionId && state.monitoringGeneration === generation) { startSegmentRecorders(); void startRtmpStreams(); }
      });
    }
  },
  onUnavailable: message => { console.info('[optional-microphone]', message); }
});
window.proctorDesktopVoice = window.createProctorDesktopVoice?.({
  context: () => state.session?.id && state.session.status !== 'FINISHED' && state.sessionToken && !state.finishedScreenVisible && !state.requirements?.isPublicTest
    ? { sessionId: state.session.id, serverUrl: state.serverUrl, token: state.sessionToken } : null,
  request: (body, context) => window.proctorApi.jsonRequest(context.serverUrl, '/api/client/voice/calls', {
    method: 'POST', body, headers: { 'x-proctor-session-token': context.token }
  }),
  getMicrophone: () => window.proctorDesktopMicrophone.clone()
});
let lastPairError = '';
const lastAlertReports = new Map();
const pendingAlertReports = new Map();
const alertRequests = new Set();
const evidenceFlushTimers = new Set();
const lastWarningAt = new Map();
const ALERT_COOLDOWN_MS = 5 * 60_000;
const examNoticeInbox = window.createProctorNoticeInbox({
  read: identity => api(`/api/client/qa?sessionId=${encodeURIComponent(identity.sessionId)}`),
  acknowledge: (identity, id) => api('/api/client/qa', { method: 'POST', body: JSON.stringify({ action: 'ack-announcement', sessionId: identity.sessionId, announcementId: id }) }),
  render: ({ current, confirming, error }) => {
    if (current) closeStartConfirmation();
    $('examNoticeModal').classList.toggle('hidden', !current);
    $('examNoticeTitle').textContent = current?.candidateId ? '发给你的公告' : '考试公告';
    $('examNoticeContent').textContent = current?.content || '';
    $('examNoticeError').textContent = error;
    $('examNoticeConfirm').disabled = confirming;
    $('examNoticeConfirm').textContent = confirming ? '确认中…' : '确认已读';
  }
});
let warningTimer = 0;
let permissionRequestTarget = '';
let permissionRefreshOnFocus = false;
let permissionWindowBlurred = false;
let permissionFocusTimer = 0;
let lastPermissionTarget = '';
let setupActionActive = false;
const setupActionButtons = new Set(['permissionStatusBtn', 'permissionBtn', 'pairBtn', 'qrLoginBtn', 'refreshPairBtn', 'credentialSubmitBtn', 'cancelLoginRequestBtn', 'loginBackBtn']);

const captureProfile = {
  nativeWindows7: false,
  width: 1920,
  height: 1080,
  frameRate: 30,
  cameraWidth: 1280,
  cameraHeight: 720,
  cameraFrameRate: 20,
  screenLiveBitrate: 3_000_000,
  cameraLiveBitrate: 450_000,
  recordingFrameRate: 20,
  screenBitrate: 3_000_000,
  cameraBitrate: 600_000,
  audioBitrate: 32_000,
  liveFrameWidth: 1920,
  liveFrameQuality: 0.85
};

function configureCaptureProfile(os) {
  captureProfile.nativeWindows7 = /^win32 6\.1(?:\.|\s|$)/.test(os || '');
  if (!/^win32 6\.1(?:\.|\s|$)/.test(os || '')) return;
  // Windows 7 runs the Chromium encoders in software. Keep readable source
  // resolution while reducing redundant full-frame copies and encoding work.
  captureProfile.frameRate = 15;
  captureProfile.cameraFrameRate = 15;
  captureProfile.recordingFrameRate = 10;
}

async function saveRendererRecovery() {
  if (!window.proctorApi.saveRendererRecovery) return;
  const active = state.session && state.session.status !== 'FINISHED' && !state.sessionRevoked && state.sessionToken;
  const fields = (source, keys) => source && Object.fromEntries(keys.map(key => [key, source[key]]));
  const payload = active ? {
    serverUrl: state.serverUrl, sessionServerOrigin: state.sessionServerOrigin, sessionToken: state.sessionToken,
    session: fields(state.session, [
      'id', 'examId', 'candidateId', 'status', 'approvedAt', 'startedAt', 'effectiveEndAt', 'endedAt',
      'revokedAt', 'lockdown', 'lockdownReason', 'memberName', 'miniProgramOfflineAt', 'unlockNonce',
      'peripheralsBaselineFingerprint', 'lastPeripheralsFingerprint', 'updatedAt'
    ]),
    candidate: fields(state.candidate, ['id', 'name', 'examNumber', 'teamName', 'teamMembers', 'seatNo']),
    exam: fields(state.exam, ['id', 'name', 'platform', 'platformBaseUrl', 'platformContestId', 'rules',
      'startAt', 'latestStartAt', 'endAt', 'durationMinutes', 'contestRule', 'flexible', 'updatedAt']),
    requirements: fields(state.requirements, [
      'roomName', 'requireFrontCamera', 'requireSecondCamera', 'isPublicTest', 'saveFullRecording', 'saveIncidentRecording'
    ]),
    baselineFingerprint: state.baselineFingerprint, pairCode: state.pairCode, pairPollToken: state.pairPollToken
  } : null;
  const previous = state.recoveryPayload;
  if (payload === previous || (payload && previous && Object.entries(payload).every(([key, value]) => {
    if (value && typeof value === 'object') {
      const before = previous[key];
      return before && Object.entries(value).every(([field, next]) => field === 'updatedAt' || before[field] === next);
    }
    return previous[key] === value;
  }))) return;
  state.recoveryPayload = payload;
  try {
    await window.proctorApi.saveRendererRecovery(payload);
  } catch (error) {
    if (state.recoveryPayload === payload) state.recoveryPayload = undefined;
    // Recovery is a crash fallback. Failure to cache must not prevent the
    // current authenticated session from heartbeating or applying a lock.
    console.warn('[renderer-recovery-save]', errorMessage(error));
  }
}

async function restoreRendererRecovery(saved) {
  const contextVersion = state.loginContextVersion;
  Object.assign(state, saved);
  if (window.PROCTOR_RELEASE_CHANNEL === 'unified') window.PROCTOR_PUBLIC_API_URL = state.serverUrl;
  setOnly('waitingPanel');
  $('waitingHint').textContent = '正在恢复考试，请稍等…';
  $('app').inert = true;
  await configureContestBrowser();
  if (contextVersion !== state.loginContextVersion) return;
  // Revalidate the original token and current session before reopening the
  // contest. The server retains the start time, lock state and exam deadline.
  await sendHeartbeat();
  if (contextVersion !== state.loginContextVersion) return;
  if (!state.finishedScreenVisible) {
    await startSubmittedMonitoring(state.session, state.requirements);
    if (contextVersion !== state.loginContextVersion) return;
    if (!state.finishedScreenVisible) {
      await ensureScreenCapture();
      if (state.requirements?.requireFrontCamera) void startOptionalCameraCapture();
      if (contextVersion !== state.loginContextVersion) return;
      startSegmentRecorders();
      void startRtmpStreams();
    }
  }
  if (!state.finishedScreenVisible) {
    if (state.session.approvedAt && ['APPROVED', 'IN_EXAM', 'LOCKED'].includes(state.session.status)) await enterApproved();
    else if (state.pairCode && state.pairPollToken) {
      $('waitingHint').textContent = '连接已恢复，正在等待监考审核。';
      clearInterval(state.pairTimer);
      state.pairTimer = window.setInterval(pollPair, 2500);
    }
  }
  $('app').inert = false;
  await window.proctorApi.rendererRecoveryComplete?.();
}

function apiUrl(path) {
  return `${state.serverUrl.replace(/\/$/, '')}${path}`;
}

function synchronizeExamClock(data, origin) {
  const value = typeof data?.serverNow === 'string' ? Date.parse(data.serverNow) : NaN;
  const previous = state.serverClock?.origin === origin ? state.serverClock : null;
  if (Number.isFinite(value) && (!previous || value > previous.serverAt)) {
    state.serverClock = { origin, serverAt: value, observedAt: performance.now(), lastRead: previous?.lastRead ?? value };
  }
}

function examServerNow() {
  const clock = state.serverClock;
  if (clock?.origin !== state.serverUrl) return Date.now();
  clock.lastRead = Math.max(clock.lastRead, clock.serverAt + Math.max(0, performance.now() - clock.observedAt));
  return clock.lastRead;
}

function acceptSessionSnapshot(snapshot) {
  if (!snapshot?.id) return false;
  const current = state.session;
  if (current?.id === snapshot.id) {
    // Pair polling, exam start and heartbeats can complete out of order.
    // An older response must not undo a proctor lock or reopen a finished exam.
    if (current.status === 'FINISHED' && snapshot.status !== 'FINISHED') return false;
    const previousAt = Date.parse(current.updatedAt), incomingAt = Date.parse(snapshot.updatedAt);
    if (Number.isFinite(previousAt) && (!Number.isFinite(incomingAt) || incomingAt < previousAt)) return false;
  }
  state.session = { ...(current?.id === snapshot.id ? current : {}), ...snapshot };
  if (state.session.unlockNonce && (current?.id !== snapshot.id || current.unlockNonce !== state.session.unlockNonce)) {
    state.peripheralUnlockObserved = {
      sessionId: snapshot.id, nonce: state.session.unlockNonce, at: globalThis.performance?.now()
    };
  }
  return true;
}

function acceptExamTiming(timing, sessionId) {
  if (!timing || !state.exam || state.session?.id !== sessionId || timing.examId !== state.exam.id ||
      state.session.examId !== timing.examId) return false;
  const updated = Date.parse(timing.updatedAt), previous = Date.parse(state.exam.updatedAt);
  const start = Date.parse(timing.startAt), end = Date.parse(timing.endAt), latest = Date.parse(timing.latestStartAt);
  if (![updated, start, end, latest].every(Number.isFinite) || start >= end || latest < start || latest > end ||
      !Number.isFinite(timing.durationMinutes) || timing.durationMinutes <= 0 ||
      typeof timing.flexible !== 'boolean' || !['KS', 'IOI', 'OI', 'GPLT', 'LANQIAO', 'XCPC', 'ACM'].includes(timing.contestRule) ||
      Number.isFinite(previous) && updated < previous) return false;
  // The running clock reads state.exam on every tick. Keep the session,
  // drafts, capture and browser in place when an administrator changes time.
  state.exam = { ...state.exam, startAt: timing.startAt, latestStartAt: timing.latestStartAt, endAt: timing.endAt,
    durationMinutes: timing.durationMinutes, flexible: timing.flexible, contestRule: timing.contestRule, updatedAt: timing.updatedAt,
    ...(isBrowserExam() && typeof timing.platformBaseUrl === 'string' && typeof timing.platformContestId === 'string' ? {
      platformBaseUrl: timing.platformBaseUrl, platformContestId: timing.platformContestId, browserPolicy: timing.browserPolicy,
    } : {}),
  };
  return true;
}

function clientAuthHeaders(serverUrl = state.serverUrl) {
  return state.sessionToken && state.sessionServerOrigin === new URL(serverUrl).origin
    ? { 'x-proctor-session-token': state.sessionToken } : {};
}

function clientRequestIsCurrent(context, path) {
  return context.serverUrl === state.serverUrl && context.version === state.loginContextVersion
    && (path === '/api/health' || context.sessionId === state.session?.id && context.token === state.sessionToken)
    && (!path.startsWith('/api/client/pair?') || context.pairCode === state.pairCode && context.pollToken === state.pairPollToken);
}

function requestUsesCurrentToken(options, token) {
  const headers = new Headers(options.headers);
  const sent = headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1] || headers.get('x-proctor-session-token') || token;
  return sent === token;
}

async function handleRevokedClientSession(message = '电脑和第二机位连接均已失效，请重新登录。') {
  if (state.sessionRevoked) return;
  state.sessionRevoked = true;
  await resetWaitingLogin(message);
}

function watchScreenControl(session = state.session) {
  if (!session?.id || !state.sessionToken || state.sessionServerOrigin !== new URL(state.serverUrl).origin) return;
  // Independent main-process polling also covers pending review, the time
  // before the exam starts, the finished page, and renderer refreshes.
  void window.proctorApi.watchScreenControl({
    baseUrl: state.serverUrl, sessionId: session.id, token: state.sessionToken
  }).catch((error) => console.warn('[screen-control]', errorMessage(error)));
}

function normalizeServerUrl(value) {
  const trimmed = String(value || '').trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('请填写监考服务器地址');
  const parsed = new URL(trimmed);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('服务器地址必须以 http:// 或 https:// 开头');
  return parsed.toString().replace(/\/$/, '');
}

const showToast = window.createProctorToast($('actionToast'));

function friendlyNetworkError(error) {
  return window.proctorUserMessage(error);
}

function showError(error, fallback) {
  console.error('[client]', error);
  showToast(window.proctorUserMessage(error, fallback));
}

function shouldFallbackToRendererFetch(error) {
  const message = errorMessage(error);
  return [
    'ERR_ADDRESS_UNREACHABLE',
    'ERR_NETWORK_ACCESS_DENIED',
    'ERR_CONNECTION_TIMED_OUT',
    'ERR_CONNECTION_RESET',
    'ERR_CONNECTION_CLOSED',
    'ERR_INTERNET_DISCONNECTED',
    'ERR_NAME_NOT_RESOLVED'
  ].some((code) => message.includes(code));
}

async function fetchJsonFromRenderer(path, options = {}) {
  const serverUrl = options.serverUrl || state.serverUrl;
  const usesSession = path !== '/api/health';
  const token = state.sessionToken, sessionId = state.session?.id;
  const context = { serverUrl, token, sessionId, version: state.loginContextVersion, pairCode: state.pairCode, pollToken: state.pairPollToken };
  const currentTokenRequest = requestUsesCurrentToken(options, token);
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  const loginPost = (options.method || 'GET').toUpperCase() === 'POST' && [
    '/api/login-requests', '/api/client/credential-login', '/api/client/candidate-verify', '/api/client/pair', '/api/client/material-upload-ticket', '/api/client/reconnect'
  ].includes(path.split('?')[0]);
  const ojLogin = (options.method || 'GET').toUpperCase() === 'POST' && path.split('?')[0] === '/api/client/oj-cookie';
  const timer = window.setTimeout(abort, options.body instanceof FormData || ojLogin ? 60_000 : loginPost ? 40_000 : 8000);
  try {
    const response = await fetch(`${serverUrl.replace(/\/$/, '')}${path}`, {
      redirect: 'error', credentials: 'omit',
      method: options.method || 'GET',
      body: options.body,
      signal: controller.signal,
      headers: {
        ...(options.body instanceof FormData ? {} : { 'content-type': 'application/json' }),
        'x-proctor-client': 'desktop',
        ...(usesSession ? clientAuthHeaders(serverUrl) : {}),
        ...(options.headers || {})
      }
    });
    const body = await response.json();
    if (!clientRequestIsCurrent(context, path)) throw new Error('服务器或会话已切换，请重试');
    if (body?.code === 'CLIENT_SESSION_REVOKED') {
      if (usesSession && currentTokenRequest && token === state.sessionToken) await handleRevokedClientSession();
      throw new Error('会话已注销，请重新登录');
    }
    if (body?.code === 'CLIENT_DESKTOP_REPLACED') {
      if (usesSession && currentTokenRequest && token === state.sessionToken) await handleRevokedClientSession('当前电脑连接已被新电脑替换，请在新电脑继续考试。');
      throw new Error('当前电脑连接已被替换');
    }
    if (body?.code === 'OJ_LOGIN_REJECTED') throw new Error(`[OJ_LOGIN_REJECTED] ${body.message || '考试平台拒绝登录，请联系监考老师'}`);
    if (['PAIRING_EXPIRED', 'PAIRING_INVALID'].includes(body?.code)) throw new Error(`[${body.code}] ${body.message || '登录二维码已失效，请重新生成'}`);
    if (!response.ok || !body.ok) throw new Error(body.message || '请求失败');
    synchronizeExamClock(body.data, serverUrl);
    return body.data;
  } finally { window.clearTimeout(timer); options.signal?.removeEventListener('abort', abort); }
}

async function diagnoseFromRenderer(path = '/api/health', serverUrl = state.serverUrl) {
  const startedAt = Date.now();
  try {
    await fetchJsonFromRenderer(path, { serverUrl });
    return { channel: 'renderer-fetch', ok: true, elapsedMs: Date.now() - startedAt };
  } catch (error) {
    return {
      channel: 'renderer-fetch',
      ok: false,
      elapsedMs: Date.now() - startedAt,
      message: errorMessage(error)
    };
  }
}

async function probeServerAccess(path = '/api/health', serverUrl = state.serverUrl) {
  const [mainProbes, rendererProbe] = await Promise.all([
    window.proctorApi.diagnoseServer(serverUrl, path).catch(error => [{ channel: 'main-diagnose', ok: false, elapsedMs: 0, message: errorMessage(error) }]),
    diagnoseFromRenderer(path, serverUrl)
  ]);
  return [...mainProbes, rendererProbe];
}

async function allowCurrentServerHost() {
  const host = new URL(state.serverUrl).hostname;
  if (host) await window.proctorApi.setAllowedHosts([host]);
}

function currentServerHosts() {
  const addresses = [state.serverUrl, contestWebsiteOrigin(), mobileWebsiteOrigin(), state.exam?.platformBaseUrl];
  if (isBrowserExam()) {
    addresses.push(...browserPolicyRules('allowedExternalUrls').map(rule => rule.endsWith('/**') ? rule.slice(0, -2) : rule));
  }
  // Each backend has independent student and media domains.
  if (state.serverUrl.replace(/\/+$/, '') === 'https://proctoring.example.test') {
    addresses.push('https://proctorstream.example.test', 'https://proctorrtc.example.test');
  }
  if (state.serverUrl.replace(/\/+$/, '') === 'https://proctoring.example.org') {
    addresses.push('https://proctorstream.example.org', 'https://proctorrtc.example.org');
  }
  return [...new Set(addresses.filter(Boolean).flatMap((value) => {
    try { return [new URL(value).hostname]; } catch { return []; }
  }))];
}

function contestWebsiteOrigin() {
  const configured = String(window.PROCTOR_CLIENT_WEB_URL || '').trim().replace(/\/$/, '');
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      return '';
    }
  }
  try {
    const parsed = new URL(state.serverUrl);
    if (parsed.origin === 'https://proctoring.example.test') return 'https://proctorstu.example.test';
    if (parsed.origin === 'https://proctoring.example.org') return 'https://proctorstu.example.org';
    // The backend and candidate website use 4031/4032. Keep older configured
    // development addresses working when a deployment has not migrated yet.
    if (parsed.port === '4031') parsed.port = '4032';
    else if (parsed.port === '3310') parsed.port = '3320';
    else if (parsed.port === '3100') parsed.port = '3200';
    return parsed.origin;
  } catch {
    return '';
  }
}

function mobileWebsiteOrigin() {
  const configured = String(window.PROCTOR_MOBILE_WEB_URL || '').trim().replace(/\/$/, '');
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      return '';
    }
  }
  return contestWebsiteOrigin();
}

function mobileApiBase() {
  const mobile = new URL(mobileWebsiteOrigin());
  const configured = String(window.PROCTOR_PUBLIC_API_URL || state.serverUrl).trim();
  const backend = new URL(configured);
  if (!['http:', 'https:'].includes(backend.protocol)) {
    throw new Error('请配置手机可访问的监考后台地址');
  }
  if (mobile.protocol === 'https:' && backend.protocol !== 'https:') {
    throw new Error('手机 HTTPS 页面需要 HTTPS 后台地址，请检查公开 API 地址配置');
  }
  const isLoopback = (host) => host === 'localhost' || host === '[::1]' || /^127\./.test(host);
  if (isLoopback(backend.hostname) && !isLoopback(mobile.hostname)) {
    backend.hostname = mobile.hostname;
  }
  return backend.toString().replace(/\/+$/, '');
}

function mobileWebsiteUrl() {
  const origin = mobileWebsiteOrigin();
  if (!origin) return '';
  return new URL(origin === new URL(state.serverUrl).origin ? '/candidate' : '/', origin).toString();
}

function mediaRtmpBase() {
  const configured = String(window.PROCTOR_MEDIA_RTMP_BASE || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const server = new URL(state.serverUrl);
  return `rtmp://${server.hostname}:1935`;
}

function isNovaJudgeExam() { return state.exam?.platform === 'NOVAJUDGE'; }
function isHydroBrowserExam() { return state.exam?.platform === 'HYDRO_BROWSER'; }
function isBrowserExam() { return isNovaJudgeExam() || isHydroBrowserExam(); }

function browserPolicyRules(field) {
  const rules = state.exam?.browserPolicy?.[field];
  return Array.isArray(rules) ? rules.filter(rule => typeof rule === 'string') : [];
}

function browserPolicyMatches(url, field) {
  const address = new URL(url.href);
  address.hash = '';
  return browserPolicyRules(field).some(rule => {
    if (!rule.endsWith('/**')) return address.href === rule;
    const prefix = rule.slice(0, -2);
    const path = address.origin + address.pathname;
    return path.startsWith(prefix) || path === prefix.slice(0, -1);
  });
}

async function configureContestBrowser() {
  if (!state.exam || !state.session) return;
  const { id, platform, platformBaseUrl, platformContestId } = state.exam;
  const sessionId = state.session.id;
  const contestOrigin = contestWebsiteOrigin();
  const scope = JSON.stringify([state.serverUrl, sessionId, id, platform, platformBaseUrl, platformContestId, contestOrigin]);
  const contextVersion = state.loginContextVersion;
  const current = () => contextVersion === state.loginContextVersion && state.session?.id === sessionId
    && state.exam?.id === id && state.exam.platformBaseUrl === platformBaseUrl && state.exam.platformContestId === platformContestId;
  if (state.nativeContestScope !== scope) {
    await window.proctorApi.setAllowedHosts(currentServerHosts());
    if (!current()) return;
    await window.proctorApi.setContestScope(platformBaseUrl, platformContestId, contestOrigin, platform, state.serverUrl);
    if (!current()) return;
    state.nativeContestScope = scope;
    state.nativeBrowserPolicy = '';
    resetBrowserLogin();
    resetBrowserTabs();
  }
  if (!isBrowserExam()) return;
  const policy = { allowedExternalUrls: browserPolicyRules('allowedExternalUrls'), blockedUrls: browserPolicyRules('blockedUrls') };
  const version = JSON.stringify(policy);
  if (state.nativeBrowserPolicy === version) return;
  const visibleAddresses = new Map(state.browserTabs.map(tab => [tab, tab.view.tagName === 'WEBVIEW' ? targetBrowserUrl(tab.view, tab.url) : tab.url]));
  await window.proctorApi.setExamBrowserPolicy(policy);
  if (!current()) return;
  state.nativeBrowserPolicy = version;
  for (const tab of [...state.browserTabs]) {
    if (!browserNavigationAllowed(tab.url) || visibleAddresses.has(tab) && !browserNavigationAllowed(visibleAddresses.get(tab))) {
      closeBrowserTab(tab, true);
    }
  }
}

function showBrowserLogin(phase) {
  $('novaJudgeWaiting').classList.toggle('hidden', phase === 'ready');
  $('novaJudgeCountdown').classList.toggle('hidden', phase !== 'waiting');
  $('novaJudgeLoading').classList.toggle('hidden', phase !== 'loading');
  $('novaJudgeRetryBtn').classList.toggle('hidden', phase !== 'failed' && !(phase === 'waiting' && state.contestPageRetryAt === Infinity));
  const visible = phase === 'ready' || phase === 'loading';
  $('ojView').classList.toggle('hidden', !visible || Boolean(state.browserTabs.length && state.activeBrowserTab?.view !== $('ojView')));
  for (const tab of state.browserTabs) tab.view?.classList.toggle('hidden', !visible || tab !== state.activeBrowserTab);
  $('examBrowserTabs').classList.toggle('hidden', phase !== 'ready');
  document.body.classList.toggle('novaJudgeConnecting', phase === 'loading' || phase === 'failed');
  updateLocalPreviews();
}

function contestWebsiteUrl() {
  if (isBrowserExam()) return `${state.exam.platformBaseUrl.replace(/\/$/, '')}/contest/${state.exam.platformContestId}`;
  const origin = contestWebsiteOrigin();
  if (!origin || !state.session?.id || !state.sessionToken) return '';
  const url = new URL('/contest', origin);
  url.searchParams.set('apiBase', state.serverUrl);
  url.searchParams.set('sessionId', state.session.id);
  // 会话令牌放在 URL fragment 中，避免被网页服务器日志和 Referer 记录。
  url.hash = new URLSearchParams({ sessionToken: state.sessionToken }).toString();
  return url.toString();
}

function browserNavigationAllowed(url) {
  if (!state.exam) return true;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'about:' || parsed.protocol === 'data:' || parsed.protocol === 'blob:') return true;
    if (isBrowserExam()) {
      if (browserPolicyMatches(parsed, 'blockedUrls')) return false;
      if (parsed.origin !== new URL(state.exam.platformBaseUrl).origin) return browserPolicyMatches(parsed, 'allowedExternalUrls');
    }
    // Native Hydro uses several paths; the main process validates each route and record.
    if (isHydroBrowserExam()) return parsed.origin === new URL(state.exam.platformBaseUrl).origin;
    if (isNovaJudgeExam()) {
      const origin = new URL(state.exam.platformBaseUrl).origin;
      const prefix = `/contest/${state.exam.platformContestId}`;
      return parsed.origin === origin && (parsed.pathname === prefix || parsed.pathname.startsWith(`${prefix}/`)
        || parsed.pathname === '/api/contests/' + state.exam.platformContestId + '/editorial'
        || (/\.pdf$/i.test(parsed.pathname) && /^\/api\/problems\/[^/]+\/assets\/[^/]+$/.test(parsed.pathname)));
    }
    const candidateOrigin = contestWebsiteOrigin();
    if (candidateOrigin && parsed.origin === candidateOrigin) {
      return parsed.pathname === '/contest' || parsed.pathname.startsWith('/contest/');
    }
    return false;
  } catch {
    return false;
  }
}

async function api(path, options = {}) {
  const serverUrl = state.serverUrl, token = state.sessionToken, sessionId = state.session?.id;
  const context = { serverUrl, token, sessionId, version: state.loginContextVersion, pairCode: state.pairCode, pollToken: state.pairPollToken };
  const currentTokenRequest = requestUsesCurrentToken(options, token);
  const usesSession = path !== '/api/health';
  const headers = {
    ...(usesSession ? clientAuthHeaders() : {}),
    ...(options.headers || {})
  };
  if (!(options.body instanceof FormData)) {
    try {
      const result = await window.proctorApi.jsonRequest(serverUrl, path, {
        method: options.method || 'GET',
        body: options.body ? JSON.parse(options.body) : undefined,
        headers
      });
      if (!clientRequestIsCurrent(context, path)) throw new Error('服务器或会话已切换，请重试');
      synchronizeExamClock(result, serverUrl);
      return result;
    } catch (error) {
      if (!clientRequestIsCurrent(context, path)) throw error;
      if (errorMessage(error).includes('[CLIENT_DESKTOP_REPLACED]')) {
        if (usesSession && currentTokenRequest && serverUrl === state.serverUrl && token === state.sessionToken) await handleRevokedClientSession('当前电脑连接已被新电脑替换，请在新电脑继续考试。');
        throw error;
      }
      if (errorMessage(error).includes('[CLIENT_SESSION_REVOKED]')) {
        if (usesSession && currentTokenRequest && serverUrl === state.serverUrl && token === state.sessionToken) await handleRevokedClientSession();
        throw error;
      }
      if (!['GET', 'HEAD', 'OPTIONS'].includes((options.method || 'GET').toUpperCase()) || !shouldFallbackToRendererFetch(error)) throw error;
      if (!clientRequestIsCurrent(context, path)) throw new Error('服务器或会话已切换，请重试');
      return fetchJsonFromRenderer(path, { ...options, serverUrl });
    }
  }
  return fetchJsonFromRenderer(path, options);
}

let uploadDbConnection = null;
function openUploadDb() {
  if (uploadDbConnection) return uploadDbConnection;
  const connecting = new Promise((resolve, reject) => {
    const nativeHost = Boolean(window.chrome?.webview);
    const request = indexedDB.open('cwnupaa-proctor-offline', nativeHost ? 3 : 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('uploads')) {
        db.createObjectStore('uploads', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('alerts')) db.createObjectStore('alerts', { keyPath: 'id' });
      if (nativeHost && !db.objectStoreNames.contains('migration-receipts')) db.createObjectStore('migration-receipts');
    };
    request.onsuccess = () => {
      const db = request.result;
      const release = () => {
        if (uploadDbConnection === connecting) uploadDbConnection = null;
      };
      db.onversionchange = () => { release(); db.close(); };
      db.onclose = release;
      if (uploadDbConnection === connecting) resolve(db);
      else db.close();
    };
    request.onerror = () => reject(request.error || new Error('离线队列打开失败'));
    request.onblocked = () => reject(new Error('离线队列正在被另一个窗口使用'));
  });
  uploadDbConnection = connecting;
  void connecting.catch(() => {
    if (uploadDbConnection === connecting) uploadDbConnection = null;
  });
  return connecting;
}

async function withUploadStore(mode, callback, storeName = 'uploads') {
  const db = await openUploadDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const request = callback(transaction.objectStore(storeName));
    // Request success precedes the durable IndexedDB transaction commit.
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error || new Error('离线录像保存事务已取消'));
    transaction.onerror = () => reject(transaction.error || new Error('离线录像保存失败'));
    request.onerror = () => reject(request.error || new Error('离线队列读写失败'));
  });
}

async function queueUpload(blob, filename, fields, sessionToken = state.sessionToken, serverUrl = state.serverUrl) {
  const item = {
    id: fields.uploadId || window.proctorUploadId(), blob, filename, fields, sessionToken, serverUrl, createdAt: Date.now()
  };
  // Retain an in-memory copy if disk quota/IndexedDB fails, and keep retrying.
  state.uploadFallback.set(item.id, item);
  try {
    await withUploadStore('readwrite', (store) => store.put(item));
    state.uploadFallback.delete(item.id);
    state.uploadRecent.set(item.id, item);
    while (state.uploadRecent.size > 8) state.uploadRecent.delete(state.uploadRecent.keys().next().value);
  } catch (error) {
    warnCandidate('录像暂未能保存到本地磁盘，正在重试上传；请勿退出客户端，并联系监考老师。', 'recording-storage');
    console.error('[recording-storage]', error);
  }
  ensureUploadFlushTimer();
}

async function deleteQueuedUpload(id) {
  await withUploadStore('readwrite', (store) => store.delete(id));
}

async function listQueuedUploads(serverUrl, sessionId) {
  const db = await openUploadDb();
  return new Promise((resolve, reject) => {
    const items = [];
    const transaction = db.transaction('uploads', 'readonly');
    const store = transaction.objectStore('uploads');
    const cursor = store.openKeyCursor();
    transaction.oncomplete = () => resolve(items);
    transaction.onabort = () => reject(transaction.error || new Error('离线录像队列读取失败'));
    transaction.onerror = () => reject(transaction.error || new Error('离线录像队列读取失败'));
    cursor.onsuccess = () => {
      const entry = cursor.result;
      if (!entry) return;
      if ((state.uploadRetryAt.get(String(entry.primaryKey)) || 0) > Date.now()) { entry.continue(); return; }
      const request = store.get(entry.primaryKey);
      request.onsuccess = () => {
        const item = request.result;
        if (item && (item.serverUrl ? item.serverUrl === serverUrl : sessionId && item.fields?.sessionId === sessionId)) {
          items.push(item);
        }
        if (items.length < 8) entry.continue();
      };
    };
  });
}

async function uploadBlob(blob, filename, fields, sessionToken = state.sessionToken, serverUrl = state.serverUrl) {
  const form = new FormData();
  form.append('file', blob, filename);
  Object.entries(fields).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') form.append(key, String(value));
  });
  const abort = new AbortController();
  const timeout = window.setTimeout(() => abort.abort(), 60_000);
  try {
    return await fetchJsonFromRenderer('/api/client/upload', {
      method: 'POST', serverUrl, body: form, signal: abort.signal,
      headers: { 'x-proctor-session-token': sessionToken || '' }
    });
  } finally {
    window.clearTimeout(timeout);
  }
}

async function uploadLiveFrameBlob(blob, channel) {
  if (!state.session?.id) return;
  const form = new FormData();
  form.append('file', blob, `live-${channel}.jpg`);
  form.append('sessionId', state.session.id);
  form.append('channel', channel);
  form.append('capturedAt', new Date().toISOString());
  await api('/api/client/live-frame', { method: 'POST', body: form });
}

function captureVideoElementFrame(video, maxWidth = 960, quality = 0.68) {
  return new Promise((resolve, reject) => {
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      reject(new Error('视频画面尚未就绪'));
      return;
    }
    const scale = Math.min(1, maxWidth / video.videoWidth);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) {
      reject(new Error('无法创建画布'));
      return;
    }
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('实时帧编码失败'));
    }, 'image/jpeg', quality);
  });
}

async function uploadLiveFrame(channel, videoId) {
  if (!state.session?.id || state.session.status === 'FINISHED' || state.liveFrameBusy[channel]) return;
  state.liveFrameBusy[channel] = true;
  try {
    const blob = await captureVideoElementFrame($(videoId), channel === 'DESKTOP_SCREEN' ? captureProfile.liveFrameWidth : captureProfile.cameraWidth, channel === 'DESKTOP_SCREEN' ? captureProfile.liveFrameQuality : 0.62);
    await uploadLiveFrameBlob(blob, channel);
  } catch (error) {
    console.warn('实时预览帧上传失败', channel, errorMessage(error));
    // Live frames are best-effort; evidence clips and heartbeats still report failures.
  } finally {
    state.liveFrameBusy[channel] = false;
  }
}

function uploadLiveFrames() {
  // RTMP/HLS is the real-time transport. Live frames are no longer used for monitoring.
}

async function flushUploadQueue() {
  if (state.uploadFlushBusy || performance.now() < state.uploadFlushRetryAt) return;
  const serverUrl = state.serverUrl;
  const sessionId = state.session?.id;
  const contextVersion = state.loginContextVersion;
  const isCurrent = () => serverUrl === state.serverUrl && sessionId === state.session?.id
    && contextVersion === state.loginContextVersion;
  state.uploadFlushBusy = true;
  try {
    const disk = await listQueuedUploads(serverUrl, sessionId).catch(() => []);
    const diskIds = new Set([...disk.map((item) => item.id), ...state.uploadRecent.keys()]);
    const queued = [...new Map([...disk, ...state.uploadRecent.values(), ...state.uploadFallback.values()].map((item) => [item.id, item])).values()];
    const priority = item => item.fields?.sessionId === sessionId && (!item.serverUrl || item.serverUrl === serverUrl)
      && (state.uploadRecent.has(item.id) || state.uploadFallback.has(item.id)) ? 0 : 1;
    queued.sort((a, b) => priority(a) - priority(b) || a.createdAt - b.createdAt);
    let attempts = 0;
    for (const item of queued) {
      if (!isCurrent()) break;
      // Never send a saved session token to a different configured server.
      if (item.serverUrl && item.serverUrl !== serverUrl) continue;
      if (!item.serverUrl && (!sessionId || item.fields?.sessionId !== sessionId)) continue;
      if ((state.uploadRetryAt.get(item.id) || 0) > Date.now()) continue;
      if (attempts++ >= 8) break;
      try {
        if (state.uploadFallback.has(item.id)) {
          await withUploadStore('readwrite', (store) => store.put(item)).then(() => {
            diskIds.add(item.id);
            state.uploadFallback.delete(item.id);
          }).catch(() => {});
        }
        // Saving the in-memory fallback can finish after switching backend or
        // session. Leave it on disk for the right connection to pick up.
        if (!isCurrent()) break;
        const token = item.fields?.sessionId === sessionId ? state.sessionToken : item.sessionToken;
        await uploadBlob(item.blob, item.filename, item.fields || {}, token, serverUrl);
        state.uploadFallback.delete(item.id);
        if (diskIds.has(item.id)) await deleteQueuedUpload(item.id);
        state.uploadRecent.delete(item.id);
        state.uploadRetryAt.delete(item.id);
        if (isCurrent()) {
          state.uploadFlushRetryAt = 0;
          state.uploadFlushFailures = 0;
        }
      } catch (error) {
        if (!isCurrent()) break;
        const message = errorMessage(error);
        state.uploadRetryAt.set(item.id, Date.now() + (/补传窗口已关闭|令牌无效|考试已结束|客户端会话不存在/.test(message) ? 60_000 : 10_000));
        // An expired token is not permission to destroy unuploaded evidence.
        warnCandidate('仍有录像片段未上传成功，客户端会继续重试；请勿退出客户端。', 'recording-upload');
        if (!/补传窗口已关闭|令牌无效|考试已结束|客户端会话不存在/.test(message)) {
          state.uploadFlushFailures = Math.min(state.uploadFlushFailures + 1, 4);
          state.uploadFlushRetryAt = performance.now() + Math.min(30_000, 2000 * 2 ** state.uploadFlushFailures) * (0.75 + Math.random() * 0.5);
          break;
        }
      }
    }
  } finally {
    state.uploadFlushBusy = false;
  }
}

function ensureUploadFlushTimer() {
  if (!state.uploadFlushTimer) state.uploadFlushTimer = window.setInterval(() => {
    void flushUploadQueue();
    void flushPendingAlerts();
  }, 10000);
}

function checkServerConnection() {
  const { serverUrl, loginContextVersion } = state;
  const pending = state.serverCheckPending;
  if (pending && pending.serverUrl === serverUrl && pending.loginContextVersion === loginContextVersion) return pending.task;
  const task = runServerConnectionCheck(serverUrl, loginContextVersion).finally(() => {
    if (state.serverCheckPending?.task === task) state.serverCheckPending = null;
  });
  state.serverCheckPending = { serverUrl, loginContextVersion, task };
  return task;
}

async function runServerConnectionCheck(serverUrl, loginContextVersion) {
  const requestId = ++state.serverCheckRequestId;
  const current = () => serverUrl === state.serverUrl && requestId === state.serverCheckRequestId
    && loginContextVersion === state.loginContextVersion;
  const box = $('serverStatusText').parentElement;
  box.classList.remove('ok', 'bad');
  $('serverStatusText').textContent = `连接检测中：${state.serverUrl}`;
  try {
    await allowCurrentServerHost();
    if (!current()) return false;
    await api('/api/health');
    if (!current()) return false;
    state.networkAccessProbe = [{ channel: 'client-request', ok: true, elapsedMs: 0 }];
  } catch (error) {
    if (!current()) return false;
    state.networkAccessProbe = null;
    const probes = await probeServerAccess('/api/health', serverUrl).catch(() => null);
    if (!current()) return false;
    state.networkAccessProbe = probes;
    if (!networkAccessOk()) {
      box.classList.add('bad');
      $('serverStatusText').textContent = '连接失败';
      showError(error);
      setCheck('serverCheck', false, `本地网络：未授权或不可达；${friendlyNetworkError(error)}`);
      return false;
    }
  }
  box.classList.remove('bad');
  box.classList.add('ok');
  $('serverStatusText').textContent = `已连接：${serverUrl}`;
  setCheck('serverCheck', true, '本地网络：已授权，监考服务器可访问');
  ensureUploadFlushTimer();
  void flushUploadQueue();
  void flushPendingAlerts();
  return true;
}

async function saveServerUrlFromInput() {
  try {
    const nextServer = normalizeServerUrl($('serverUrlInput').value);
    const channel = window.PROCTOR_RELEASE_CHANNEL;
    if (['public', 'intranet'].includes(channel)
        && new URL(nextServer).origin !== new URL(window.PROCTOR_DEFAULT_SERVER_URL).origin) {
      throw new Error(`${channel === 'intranet' ? '内网' : '公网'}客户端只能连接配置的监考后台，请使用对应网络的安装包。`);
    }
    if (new URL(nextServer).origin !== new URL(state.serverUrl).origin) {
      await resetWaitingLogin('服务器已更换，请重新登录。');
    }
    if (nextServer !== state.serverUrl) { state.systemReady = false; state.mediaReady = false; state.mediaProbeResults = {}; state.screenCaptureProbe = null; }
    state.serverUrl = nextServer;
    localStorage.setItem('proctorServerUrl', state.serverUrl);
    await refreshPermissionStatus('服务器地址已保存。').catch(() => null);
  } catch (error) {
    const box = $('serverStatusText').parentElement;
    box.classList.remove('ok');
    box.classList.add('bad');
    $('serverStatusText').textContent = '连接失败';
    showError(error);
  }
}

function setOnly(id) {
  if (id !== 'examPanel') closeStartConfirmation();
  if (id !== 'examPanel' && id !== 'waitingPanel') { examNoticeInbox.clear(); $('appealModal').classList.add('hidden'); }
  ['setupPanel', 'loginPanel', 'waitingPanel', 'examPanel', 'finishedPanel'].forEach((item) => $(item).classList.toggle('hidden', item !== id));
  document.body.classList.toggle('novaJudgeMode', id === 'examPanel' && isBrowserExam());
  if (id !== 'examPanel' || !isBrowserExam()) document.body.classList.remove('novaJudgeConnecting');
  document.body.classList.toggle('examMode', id === 'examPanel' || id === 'finishedPanel');
  updateLocalPreviews();
}

function setCheck(id, ok, text) {
  const el = $(id);
  if (id === 'serverCheck') {
    if (el.textContent !== text) el.textContent = text;
    el.classList.toggle('ok', ok === true);
    el.classList.toggle('bad', ok === false);
    return;
  }
  const label = id === 'screenCheck' ? '屏幕检测' : id === 'cameraCheck' ? '摄像头与麦克风检测' : '系统检查';
  // Keep the failure and in-progress details. Permission flags alone cannot
  // override a failed hardware/VM check or turn "checking" into "passed".
  const message = text || `${label}：${ok === true ? '已通过' : ok === null ? '检测中' : '未通过'}`;
  if (el.textContent !== message) el.textContent = message;
  el.classList.toggle('ok', ok === true);
  el.classList.toggle('bad', ok === false);
}

function updateSetupButtons() {
  const busy = setupActionActive || Boolean(permissionRequestTarget) || state.loginResetting;
  for (const id of ['qrLoginBtn', 'credentialLoginBtn', 'loginBackBtn', 'refreshPairBtn', 'credentialSubmitBtn']) $(id).disabled = busy || Boolean(state.session);
  $('cancelLoginRequestBtn').disabled = busy;
  $('permissionStatusBtn').disabled = busy;
  $('permissionBtn').disabled = busy || !state.systemReady;
  $('pairBtn').disabled = busy || state.clientUpdate.required || !(state.systemReady && state.mediaReady && state.desktopInfo);
  const steps = [
    { id: 'permissionStatusBtn', complete: state.systemReady, current: !state.systemReady },
    { id: 'permissionBtn', complete: state.mediaReady, current: state.systemReady && !state.mediaReady },
    { id: 'pairBtn', complete: state.loginStepReached, current: state.mediaReady && !state.loginStepReached }
  ];
  for (const step of steps) {
    const button = $(step.id);
    button.classList.toggle('step-complete', step.complete);
    button.classList.toggle('step-current', step.current);
    if (step.current) button.setAttribute('aria-current', 'step'); else button.removeAttribute('aria-current');
  }
}

function selectLoginMethod(method) {
  state.loginMethod = method;
  $('qrLoginBtn').classList.toggle('login-selected', method === 'qr');
  $('credentialLoginBtn').classList.toggle('login-selected', method === 'credentials');
  $('qrLoginBtn').setAttribute('aria-pressed', String(method === 'qr'));
  $('credentialLoginBtn').setAttribute('aria-pressed', String(method === 'credentials'));
  $('qrLoginContent').classList.toggle('hidden', method !== 'qr');
  $('credentialForm').classList.toggle('hidden', method !== 'credentials');
}

function renderClientUpdate(status) {
  if (status.serverOrigin && !state.session) {
    const origin = new URL(status.serverOrigin).origin;
    if (origin !== new URL(state.serverUrl).origin) {
      clearInterval(state.pairTimer); state.pairTimer = 0;
      state.sessionToken = ''; state.sessionServerOrigin = '';
      state.pairCode = ''; state.pairPollToken = ''; state.pairPollContext = null; state.pairPollBusy = false;
      state.loginRequest = null; state.candidate = null; state.exam = null; state.requirements = null;
      state.mobileReconnectPairCode = ''; state.mobileReconnectPairExpiresAt = 0;
      state.mobileReconnectQrContext = null; state.mobileReconnectQrGenerating = false;
      state.loginStepReached = false; state.networkAccessProbe = null;
      state.systemReady = false; state.mediaReady = false; state.mediaProbeResults = {}; state.screenCaptureProbe = null;
      state.serverUrl = origin;
      localStorage.removeItem('proctorServerUrl');
      setOnly('setupPanel');
      setCheck('serverCheck', false, '后台已切换，请重新检测连接');
      void checkServerConnection().catch(() => {});
    }
    if (window.PROCTOR_RELEASE_CHANNEL === 'unified') window.PROCTOR_PUBLIC_API_URL = origin;
  }
  state.clientUpdate = status;
  $('clientVersionStatus').textContent = `${status.releaseChannel ? (status.releaseChannel === 'intranet' ? '已选择内网后台 · ' : '已选择公网后台 · ') : ''}${status.message}`;
  const visible = status.required && !state.session;
  $('clientUpdateModal').classList.toggle('hidden', !visible);
  $('app').inert = visible;
  if (visible && !$('clientUpdateModal').contains(document.activeElement)) $('clientUpdateExit').focus();
  $('clientUpdateTitle').textContent = status.phase === 'available' ? '请更新监考客户端' : status.phase === 'error' ? '客户端需要完成版本检查' : status.phase === 'checking' ? '正在检查最新版本' : '正在更新客户端';
  $('clientUpdateMessage').textContent = status.message;
  $('clientUpdateVersions').textContent = `当前版本 v${status.currentVersion || '-'}${status.latestVersion ? ` · 最新版本 v${status.latestVersion}` : ''}${status.serverOrigin ? `\n连接后台：${status.serverOrigin}` : ''}`;
  $('clientUpdateNotes').textContent = status.notes || '';
  $('clientUpdateProgress').classList.toggle('hidden', !['downloading', 'installing'].includes(status.phase));
  $('clientUpdateProgress').value = status.percent || 0;
  $('clientUpdateProgressText').textContent = status.phase === 'downloading' ? `${Math.floor(status.percent || 0)}%` : '';
  $('clientUpdateDownload').classList.toggle('hidden', status.phase !== 'available');
  $('clientUpdateRetry').classList.toggle('hidden', status.phase !== 'error');
  updateSetupButtons();
}

function renderNovaJudgeSubmit(status) {
  $('submitCliStatus').classList.toggle('hidden', status.phase === 'idle' || !isNovaJudgeExam());
  $('submitCliStatus').classList.toggle('failed', status.phase === 'error');
  $('submitCliMessage').textContent = status.message;
  $('submitCliRetry').classList.toggle('hidden', status.phase !== 'error');
}
async function ensureLatestClient(mode = 'login') {
  try {
    const status = mode === 'retry' || !state.session
      ? await window.proctorApi.checkClientUpdate(mode === 'startup')
      : await window.proctorApi.getClientUpdateStatus();
    renderClientUpdate(status);
  }
  catch (error) { renderClientUpdate({ phase: 'error', required: true, message: errorMessage(error), currentVersion: state.desktopInfo?.clientVersion, percent: 0 }); }
  return !state.clientUpdate.required;
}

function warnCandidate(message, key = message) {
  const now = Date.now();
  const lastAt = lastWarningAt.get(key) || 0;
  if (now - lastAt < ALERT_COOLDOWN_MS) return;
  lastWarningAt.set(key, now);
  const box = $('candidateWarning');
  box.textContent = message;
  box.classList.remove('hidden');
  clearTimeout(warningTimer);
  warningTimer = window.setTimeout(() => box.classList.add('hidden'), 8000);
}

async function reportAlert(type, severity, message, withEvidence = false, observation = {}) {
  if (state.requirements?.isPublicTest) return false;
  if (!state.session || state.session.status === 'FINISHED' || state.finishedScreenVisible) return false;
  const sessionId = state.session.id;
  const cooldownKey = `${state.serverUrl}:${sessionId}:${type}${observation.key ? `:${observation.key}` : ''}`;
  const now = Date.now();
  const lastAt = lastAlertReports.get(cooldownKey) || 0;
  if (!observation.transition && now - lastAt < ALERT_COOLDOWN_MS) return false;
  // Confirmed recovery followed by a new incident must survive the ordinary
  // cooldown and must not overwrite an earlier incident still queued offline.
  const eventId = window.proctorUploadId();
  const key = observation.transition ? `${cooldownKey}:${eventId}` : cooldownKey;
  if (alertRequests.has(key)) return false;
  let pending = pendingAlertReports.get(key);
  if (!pending) {
    pending = {
      id: key, cooldownKey, serverUrl: state.serverUrl, sessionToken: state.sessionToken,
      payload: { sessionId, type, severity, message, eventId, occurredAt: new Date(now).toISOString() }
    };
    pendingAlertReports.set(key, pending);
    markRecordingEvent({ id: pending.payload.eventId, occurredAt: pending.payload.occurredAt, channel: window.proctorEvidenceChannel(type, { message }) });
    if (withEvidence) captureEvidenceNow();
    await withUploadStore('readwrite', (store) => store.put(pending), 'alerts').catch(() => {});
  }
  ensureUploadFlushTimer();
  return sendPendingAlert(pending);
}

async function sendPendingAlert(pending) {
  const key = pending.id;
  if (pending.serverUrl !== state.serverUrl || alertRequests.has(key)) return false;
  alertRequests.add(key);
  const abort = new AbortController();
  const timeout = window.setTimeout(() => abort.abort(), 30_000);
  try {
    await fetchJsonFromRenderer('/api/client/alerts', {
      method: 'POST',
      serverUrl: pending.serverUrl,
      signal: abort.signal,
      headers: { 'x-proctor-session-token': pending.payload.sessionId === state.session?.id ? state.sessionToken : pending.sessionToken },
      body: JSON.stringify(pending.payload)
    });
    const cooldownKey = pending.cooldownKey || key;
    lastAlertReports.set(cooldownKey, Math.max(lastAlertReports.get(cooldownKey) || 0, new Date(pending.payload.occurredAt).getTime()));
    pendingAlertReports.delete(key);
    await withUploadStore('readwrite', (store) => store.delete(key), 'alerts').catch(() => {});
    return true;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timeout);
    alertRequests.delete(key);
  }
}

async function flushPendingAlerts() {
  if (state.alertFlushRequest) return state.alertFlushRequest;
  const request = (async () => {
    const saved = await withUploadStore('readonly', (store) => store.getAll(), 'alerts').catch(() => []);
    for (const item of saved) if (!pendingAlertReports.has(item.id)) pendingAlertReports.set(item.id, item);
    const pending = [...pendingAlertReports.values()].filter(item => item.serverUrl === state.serverUrl);
    let next = 0;
    // Reconnecting a whole room must not release every persisted alert in one
    // request burst. Parallel flush callers share these same three workers.
    await Promise.all(Array.from({ length: Math.min(3, pending.length) }, async () => {
      while (next < pending.length) await sendPendingAlert(pending[next++]);
    }));
  })();
  state.alertFlushRequest = request;
  try { await request; }
  finally { if (state.alertFlushRequest === request) state.alertFlushRequest = null; }
}

function captureEvidenceNow() {
  flushRecorders();
  void flushUploadQueue();
  const sessionId = state.session?.id;
  const timer = window.setTimeout(() => {
    evidenceFlushTimers.delete(timer);
    if (state.session?.id === sessionId) {
      flushRecorders();
      void flushUploadQueue();
    }
  }, 20000);
  evidenceFlushTimers.add(timer);
}

async function runWithButtonBusy(buttonId, busyText, task) {
  const setup = setupActionButtons.has(buttonId);
  if (setup && (setupActionActive || permissionRequestTarget || state.loginResetting)) return null;
  const contextVersion = state.loginContextVersion, serverUrl = state.serverUrl;
  if (setup) setupActionActive = true;
  const button = $(buttonId);
  const originalText = button.textContent;
  const wasDisabled = button.disabled;
  button.textContent = busyText;
  button.disabled = true;
  button.classList.add('loading');
  if (setup) updateSetupButtons();
  try {
    return await task();
  } catch (error) {
    if (contextVersion === state.loginContextVersion && serverUrl === state.serverUrl && !state.loginResetting) showActionError(buttonId, error);
    console.error(error);
    return null;
  } finally {
    button.textContent = originalText;
    button.disabled = wasDisabled;
    button.classList.remove('loading');
    if (setup) setupActionActive = false;
    updateSetupButtons();
  }
}

function showActionError(buttonId, error) {
  $('loginStatus').textContent = '';
  if (buttonId === 'refreshPairBtn') {
    $('loginStatus').textContent = window.proctorUserMessage(error, '二维码刷新失败，请重试');
    return;
  }
  showError(error, buttonId === 'credentialSubmitBtn' || buttonId === 'qrLoginBtn'
    ? '登录未完成，请稍后重试或联系监考老师'
    : '操作未完成，请稍后重试');
}

function statusLabel(status) {
  const labels = {
    'not-determined': '未决定',
    granted: '已授权',
    denied: '已拒绝',
    restricted: '受限制',
    unknown: '未知'
  };
  return labels[status] || status || '未知';
}

function screenCaptureLive() {
  return !!state.screenStream?.getVideoTracks().some((track) => track.readyState === 'live');
}

function cameraCaptureLive() {
  return !!state.cameraStream?.getVideoTracks().some((track) => track.readyState === 'live');
}

function screenSourceUsable() {
  return state.screenCaptureProbe?.ok === true;
}

function screenAuthorized(permissions) {
  if (permissions?.platform === 'darwin') return permissions?.media?.screen === 'granted';
  return permissions?.media?.screen === 'granted' || screenCaptureLive() || screenSourceUsable();
}

function mediaAuthorized(permissions, target) {
  const status = permissions?.media?.[target];
  if (['denied', 'restricted'].includes(status)) return false;
  if (target === 'camera' && cameraCaptureLive()) return true;
  const result = state.mediaProbeResults[target];
  if (result && Date.now() - result.observedAt < 30_000) return result.ok;
  return status === 'granted';
}

function cameraAuthorized(permissions) {
  return mediaAuthorized(permissions, 'camera');
}

function accessibilityAuthorized(permissions, capabilities) {
  return permissions?.accessibility !== false || !!capabilities?.activeWindow;
}

function screenPermissionDetail(permissions) {
  if (screenCaptureLive()) return '已授权，屏幕采集中';
  if (permissions?.platform === 'darwin' && permissions.media?.screen !== 'granted') return '未开启屏幕录制权限，否则只能看到监考客户端窗口';
  if (state.screenCaptureProbe?.ok) {
    const raw = permissions?.media?.screen ? `系统状态：${statusLabel(permissions.media.screen)}` : '';
    const detail = state.screenCaptureProbe.verifiedFrame ? '已获取屏幕画面，提交登录请求后开始推流' : '已发现桌面源，检测时会试取屏幕画面';
    return [detail, raw].filter(Boolean).join('，');
  }
  if (state.screenCaptureProbe?.reason) return `实测失败：${state.screenCaptureProbe.reason}`;
  return permissions?.media ? statusLabel(permissions.media.screen) : '通过屏幕采集实测确认';
}

function networkAccessOk() {
  return !!state.networkAccessProbe?.some((probe) => probe.ok);
}

function networkAccessDetail() {
  if (!state.networkAccessProbe) return '访问监考服务器时会触发系统本地网络授权';
  if (networkAccessOk()) return `服务器可访问：${state.serverUrl}`;
  return state.networkAccessProbe.map(formatConnectionProbe).join('；');
}

function setPermissionHint(message) {
  const hint = $('macPermissionHint');
  hint.textContent = message || '';
  hint.classList.toggle('hidden', !message);
}

function permissionRuntimeDetail(permissions) {
  if (permissions?.platform !== 'darwin') return '';
  return [
    permissions.appName ? `当前应用：${permissions.appName}` : '',
    permissions.bundleId ? `标识：${permissions.bundleId}` : '',
    permissions.isPackaged === false ? '当前为开发运行身份，请给 Electron/终端或打包后的 App 对应授权。' : '',
    permissions.execPath ? `路径：${permissions.execPath}` : ''
  ]
    .filter(Boolean)
    .join(' ');
}

function stopStream(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}

function setPreviewStatus(id, text) {
  const target = $(id);
  if (target && target.textContent !== text) target.textContent = text;
}

function setPreviewStream(videoId, stream) {
  const video = $(videoId);
  if (!video || video.srcObject === stream) return;
  video.srcObject = stream || null;
}

function updateLocalPreviews() {
  const screenLive = screenCaptureLive();
  const cameraLive = cameraCaptureLive();
  const policy = window.proctorCapturePolicy(state.session, state.requirements, {
    screen: screenLive, camera: cameraLive
  });
  const hasPreview = policy.previewScreen || policy.previewCamera;
  const novaWaiting = isBrowserExam() && !$('novaJudgeWaiting').classList.contains('hidden');
  const previewVisible = hasPreview && !state.monitorPreviewHidden && !novaWaiting;
  setPreviewStream('screenPreview', previewVisible && policy.previewScreen ? state.screenStream : null);
  setPreviewStream('cameraPreview', previewVisible && policy.previewCamera ? state.cameraStream : null);
  $('screenPreviewTile').classList.toggle('hidden', !policy.previewScreen);
  $('cameraPreviewTile').classList.toggle('hidden', !policy.previewCamera);
  $('monitorPreview').classList.toggle('hidden', !previewVisible);
  $('monitorPreviewRestore').classList.toggle('hidden', !hasPreview || !state.monitorPreviewHidden || novaWaiting);
  $('monitorPreview').classList.toggle('single', policy.previewScreen !== policy.previewCamera);
  setPreviewStatus('screenPreviewStatus', screenLive ? '实时采集中' : '未采集');
  setPreviewStatus('cameraPreviewStatus', cameraLive ? '实时采集中' : '未采集');
}

function placeMonitorPreviewRestore(rect) {
  const restore = $('monitorPreviewRestore');
  const side = rect.left + rect.width / 2 < window.innerWidth / 2 ? 'left' : 'right';
  state.monitorPreviewRestoreSide = side;
  restore.classList.toggle('left', side === 'left');
  restore.classList.toggle('right', side === 'right');
  restore.querySelector('b').textContent = side === 'left' ? '›' : '‹';
  const savedTop = Number(localStorage.getItem('monitorPreviewRestoreTop'));
  const centerY = Number.isFinite(savedTop) && savedTop > 0 ? savedTop : rect.top + rect.height / 2;
  restore.style.top = `${clamp(centerY, 48, window.innerHeight - 48)}px`;
}

function hideMonitorPreview() {
  const preview = $('monitorPreview');
  if (preview.classList.contains('hidden')) return;
  placeMonitorPreviewRestore(preview.getBoundingClientRect());
  state.monitorPreviewHidden = true;
  updateLocalPreviews();
}

function restoreMonitorPreview() {
  state.monitorPreviewHidden = false;
  updateLocalPreviews();
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function monitorPreviewPosition() {
  try {
    return JSON.parse(localStorage.getItem('monitorPreviewPosition') || 'null');
  } catch {
    return null;
  }
}

function placeMonitorPreview(left, top, size) {
  const preview = $('monitorPreview');
  const bounds = size ?? preview.getBoundingClientRect();
  const nextLeft = clamp(left, 0, Math.max(0, window.innerWidth - bounds.width));
  const nextTop = clamp(top, 0, Math.max(0, window.innerHeight - bounds.height));
  preview.style.left = `${nextLeft}px`;
  preview.style.top = `${nextTop}px`;
  preview.style.right = 'auto';
  preview.style.bottom = 'auto';
  return { left: nextLeft, top: nextTop };
}

function enableMonitorPreviewDrag() {
  const preview = $('monitorPreview');
  if (!preview) return;

  const saved = monitorPreviewPosition();
  if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
    requestAnimationFrame(() => placeMonitorPreview(saved.left, saved.top));
  }

  let drag = null;
  let frame = 0;
  const draw = () => {
    frame = 0;
    if (drag?.pending) {
      drag.position = placeMonitorPreview(drag.pending.left, drag.pending.top, drag.rect);
      drag.pending = null;
    }
  };

  preview.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || drag) return;
    if (event.target.closest('button')) return;
    const rect = preview.getBoundingClientRect();
    drag = { id: event.pointerId, rect, offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top, pending: null, position: null };
    preview.classList.add('dragging');
    preview.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });

  preview.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return;
    drag.pending = { left: event.clientX - drag.offsetX, top: event.clientY - drag.offsetY };
    if (!frame) frame = requestAnimationFrame(draw);
  });

  const stopDragging = (event) => {
    if (drag?.id !== event.pointerId) return;
    if (frame) cancelAnimationFrame(frame);
    draw();
    const position = drag.position;
    drag = null;
    preview.classList.remove('dragging');
    if (preview.hasPointerCapture?.(event.pointerId)) preview.releasePointerCapture(event.pointerId);
    if (position) try { localStorage.setItem('monitorPreviewPosition', JSON.stringify(position)); } catch { /* Position still applies on this page. */ }
  };
  preview.addEventListener('pointerup', stopDragging);
  preview.addEventListener('pointercancel', stopDragging);
  preview.addEventListener('lostpointercapture', stopDragging);

  window.addEventListener('resize', () => {
    if (state.monitorPreviewHidden) {
      const savedPosition = monitorPreviewPosition();
      const width = preview.offsetWidth || 220;
      const height = preview.offsetHeight || 250;
      placeMonitorPreviewRestore({ left: savedPosition?.left ?? window.innerWidth - width - 14, top: savedPosition?.top ?? window.innerHeight - height - 14, width, height });
      return;
    }
    const rect = preview.getBoundingClientRect();
    placeMonitorPreview(rect.left, rect.top);
  });
}

function enableMonitorPreviewRestoreDrag() {
  const restore = $('monitorPreviewRestore');
  if (!restore) return;
  let dragging = false;
  let moved = false;
  let pointerStartY = 0;
  let centerOffsetY = 0;
  let centerY;

  restore.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const rect = restore.getBoundingClientRect();
    dragging = true;
    moved = false;
    centerY = undefined;
    pointerStartY = event.clientY;
    centerOffsetY = event.clientY - (rect.top + rect.height / 2);
    restore.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });

  restore.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    if (Math.abs(event.clientY - pointerStartY) > 3) moved = true;
    if (!moved) return;
    centerY = clamp(event.clientY - centerOffsetY, 48, window.innerHeight - 48);
    restore.style.top = `${centerY}px`;
  });

  const stopDragging = (event) => {
    if (!dragging) return;
    dragging = false;
    state.monitorPreviewRestoreDragged = moved;
    if (restore.hasPointerCapture?.(event.pointerId)) restore.releasePointerCapture(event.pointerId);
    if (moved && centerY !== undefined) try { localStorage.setItem('monitorPreviewRestoreTop', String(centerY)); } catch { /* The current position still applies. */ }
  };
  restore.addEventListener('pointerup', stopDragging);
  restore.addEventListener('pointercancel', (event) => {
    moved = false;
    stopDragging(event);
  });
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || '未知错误');
}

async function tryScreenCapture(label, createStream) {
  let stream = null, expired = false, timer;
  try {
    const capture = Promise.resolve().then(createStream).then(async value => {
      if (expired) { stopStream(value); throw new Error(`${label}已超时`); }
      stream = value;
      if (!stream?.getVideoTracks?.().some(track => track.readyState === 'live')) throw new Error('未获得有效视频轨道');
      await waitForVideoFrame(stream);
      if (expired) throw new Error(`${label}已超时`);
      return stream;
    });
    return await Promise.race([capture, new Promise((_, reject) => {
      timer = window.setTimeout(() => { expired = true; reject(new Error(`${label}启动超时，请完成授权后重试`)); }, 15_000);
    })]);
  } catch (error) {
    expired = true; stopStream(stream);
    throw new Error(`${label}失败：${errorMessage(error)}`);
  } finally { window.clearTimeout(timer); }
}

async function captureElectronScreenWithSource(source) {
  // Chromium 108 (Electron 22) SelectResultFromCandidates uses explicit max
  // width/height as its preferred capture size, with ANY_WITHIN_LIMIT for
  // desktop sources. Omitting min avoids upscaling small screens, not 640p.
  // https://chromium.googlesource.com/chromium/src/+/108.0.5359.215/third_party/blink/renderer/modules/mediastream/media_stream_constraints_util_video_content.cc
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: source.id,
        minFrameRate: 1,
        maxFrameRate: captureProfile.frameRate,
        maxWidth: captureProfile.width,
        maxHeight: captureProfile.height
      }
    }
  });
}

async function captureElectronScreenWithoutSource() {
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'screen',
        minFrameRate: 1,
        maxFrameRate: captureProfile.frameRate,
        maxWidth: captureProfile.width,
        maxHeight: captureProfile.height
      }
    }
  });
}

async function captureElectronScreen() {
  const sources = await permissionProbe('桌面源', () => window.chrome?.webview
    ? window.proctorApi.getDesktopSources(false)
    : window.proctorApi.getDesktopSources());
  const screenSources = sources.filter((item) => item.id?.startsWith('screen:'));
  const candidates = screenSources;
  if (!candidates.length) throw new Error('未发现可采集的屏幕源');
  const errors = [];
  for (const source of candidates) {
    try {
      return await tryScreenCapture(`直连屏幕源 ${source.name || source.id}`, () => captureElectronScreenWithSource(source));
    } catch (error) {
      errors.push(errorMessage(error));
    }
  }
  try {
    return await tryScreenCapture('无指定源直连屏幕', captureElectronScreenWithoutSource);
  } catch (error) {
    errors.push(errorMessage(error));
  }
  throw new Error(errors.join('；'));
}

function captureSystemScreenBasic() {
  return navigator.mediaDevices.getDisplayMedia({
    video: {
      frameRate: { ideal: captureProfile.frameRate, max: captureProfile.frameRate },
      width: { ideal: captureProfile.width, max: captureProfile.width },
      height: { ideal: captureProfile.height, max: captureProfile.height }
    },
    audio: false
  });
}

function captureSystemScreenLowRate() {
  return navigator.mediaDevices.getDisplayMedia({
    video: {
      frameRate: { ideal: 5, max: 15 },
      width: { ideal: captureProfile.width, max: captureProfile.width },
      height: { ideal: captureProfile.height, max: captureProfile.height }
    },
    audio: false
  });
}

async function captureScreen() {
  if (captureProfile.nativeWindows7) {
    return tryScreenCapture('Windows 7 完整桌面采集', () => window.proctorCaptureWindows7Screen(window.proctorApi));
  }
  const errors = [];
  try {
    return await captureElectronScreen();
  } catch (error) {
    errors.push(errorMessage(error));
  }

  try {
    return await tryScreenCapture('系统屏幕共享基础模式', captureSystemScreenBasic);
  } catch (error) {
    errors.push(errorMessage(error));
  }

  try {
    return await tryScreenCapture('系统屏幕共享兜底模式', captureSystemScreenLowRate);
  } catch (error) {
    errors.push(errorMessage(error));
  }

  throw new Error(errors.join('；'));
}

function waitForVideoFrame(stream) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    let settled = false;
    const cleanup = () => {
      window.clearTimeout(timer);
      video.pause();
      video.srcObject = null;
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(true);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error || '屏幕视频画面读取失败')));
    };
    const timer = window.setTimeout(() => fail(new Error('屏幕视频画面读取超时')), 5000);

    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    video.onloadeddata = finish;
    video.onerror = () => fail(new Error('屏幕视频画面读取失败'));
    video.onloadedmetadata = () => {
      const played = video.play();
      if (played?.then) {
        played
          .then(() => {
            if (typeof video.requestVideoFrameCallback === 'function') {
              video.requestVideoFrameCallback(() => finish());
            } else if (video.videoWidth || video.videoHeight) {
              finish();
            }
          })
          .catch(fail);
      } else if (video.videoWidth || video.videoHeight) {
        finish();
      }
    };
  });
}

async function probeScreenCaptureFrame() {
  let stream = null;
  try {
    stream = await captureScreen();
    return {
      ...(state.screenCaptureProbe || {}),
      ok: true,
      verifiedFrame: true,
      verifiedAt: Date.now(),
      reason: undefined
    };
  } catch (error) {
    return {
      ...(state.screenCaptureProbe || {}),
      ok: false,
      verifiedFrame: false,
      verifiedAt: undefined,
      reason: errorMessage(error)
    };
  } finally {
    stopStream(stream);
  }
}

function attachScreenTrackWatchers() {
  const stream = state.screenStream;
  stream?.getVideoTracks().forEach((track) => {
    // Preserve small code/editor text, including replacement capture tracks.
    try { track.contentHint = 'text'; } catch {}
    track.addEventListener('ended', () => {
      if (state.screenStream !== stream || state.finishedScreenVisible) return;
      setCheck('screenCheck', false, '屏幕采集：已停止');
      updateLocalPreviews();
      if (!state.session) return;
      void reportAlert('SCREEN_CAPTURE_LOST', 5, '电脑屏幕采集被停止', true);
      scheduleWindowModeCaptureRecovery(1200);
    });
    track.addEventListener('mute', () => {
      if (state.screenStream === stream && state.session && !state.finishedScreenVisible) scheduleWindowModeCaptureRecovery(1500);
    });
  });
}

function scheduleWindowModeCaptureRecovery(delay = 1200) {
  window.clearTimeout(state.captureRecoveryTimer);
  if (!state.session?.id || state.session.status === 'FINISHED' || state.finishedScreenVisible) return;
  const generation = state.monitoringGeneration;
  const sessionId = state.session.id;
  state.captureRecoveryTimer = window.setTimeout(async () => {
    state.captureRecoveryTimer = 0;
    if (generation !== state.monitoringGeneration || state.session?.id !== sessionId || state.finishedScreenVisible) return;
    if (state.captureRecoveryBusy) { scheduleWindowModeCaptureRecovery(1000); return; }
    const recovered = await recoverWindowModeCapture(generation, sessionId);
    if (!recovered && state.captureRecoveryRetries < 2 && generation === state.monitoringGeneration && state.session?.id === sessionId) {
      state.captureRecoveryRetries += 1;
      scheduleWindowModeCaptureRecovery(3000);
    }
  }, delay);
}

async function recoverWindowModeCapture(generation, sessionId) {
  state.captureRecoveryBusy = true;
  const isCurrent = () => generation === state.monitoringGeneration && state.session?.id === sessionId && !state.finishedScreenVisible;
  let replacement = null, previous = null;
  try {
    // Fullscreen/kiosk transitions can leave a track "live" but stop its
    // frames. Acquire and verify a replacement while the old stream keeps
    // recording and publishing, then replace only the screen track; the camera stays live.
    replacement = await captureScreen();
    await waitForVideoFrame(replacement);
    if (generation !== state.monitoringGeneration || state.session?.id !== sessionId || state.finishedScreenVisible) return false;
    window.proctorDesktopMicrophone?.attach?.(replacement);
    previous = state.screenStream;
    state.screenStream = replacement;
    replacement = null;
    attachScreenTrackWatchers();
    updateLocalPreviews();
    startSegmentRecorders();
    const publisher = state.whipPublishers.get('DESKTOP_SCREEN');
    const sender = publisher?.peer.getSenders().find((item) => item.track?.kind === 'video');
    if (publisher && sender && publisher.peer.connectionState === 'connected') {
      try {
        await sender.replaceTrack(state.screenStream.getVideoTracks()[0]);
        if (!isCurrent()) return false;
        const audio = state.screenStream.getAudioTracks().find(track => track.readyState === 'live');
        const audioSender = publisher.peer.getSenders().find(item => item.track?.kind === 'audio');
        if (Boolean(audio) !== Boolean(audioSender)) {
          // Adding/removing an audio transceiver needs a fresh negotiation.
          await stopWhipChannel('DESKTOP_SCREEN');
        } else {
          if (audioSender) await audioSender.replaceTrack(audio);
          if (!isCurrent()) return false;
          publisher.stream = state.screenStream;
        }
      } catch (error) {
        if (!isCurrent()) return false;
        console.warn('[capture-recovery:replace-track]', errorMessage(error));
        await stopWhipChannel('DESKTOP_SCREEN');
      }
    } else {
      await stopWhipChannel('DESKTOP_SCREEN');
    }
    if (!isCurrent()) return false;
    state.captureRecoveryRetries = 0;
    state.screenCaptureRetryAt = 0;
    return true;
  } catch (error) {
    if (isCurrent()) state.screenCaptureRetryAt = performance.now() + 30_000;
    console.warn('[capture-recovery]', errorMessage(error));
    return false;
  } finally {
    stopStream(replacement);
    if (previous && previous !== state.screenStream) stopStream(previous);
    state.captureRecoveryBusy = false;
    if (generation === state.monitoringGeneration && state.session?.id === sessionId && !state.finishedScreenVisible) void startRtmpStreams();
  }
}

async function ensureScreenCapture() {
  return ensureCaptureOnce('screen', acquireScreenCapture);
}

function ensureCaptureOnce(channel, acquire) {
  const generation = state.monitoringGeneration;
  if (state.capturePending[channel]?.generation === generation) return state.capturePending[channel].promise;
  const pending = { generation, promise: null };
  pending.promise = acquire(generation).finally(() => {
    if (state.capturePending[channel] === pending) delete state.capturePending[channel];
  });
  state.capturePending[channel] = pending;
  return pending.promise;
}

async function acquireScreenCapture(generation) {
  if (screenCaptureLive()) return true;
  const permissions = await window.proctorApi.getSystemPermissionStatus().catch(() => null);
  if (generation !== state.monitoringGeneration || state.finishedScreenVisible) return false;
  if (permissions?.platform === 'darwin' && permissions.media?.screen !== 'granted') {
    await window.proctorApi.openMacPrivacyPane('screen').catch(() => false);
    setCheck('screenCheck', false, '屏幕检测：需要开启屏幕录制权限，否则只能看到监考客户端窗口');
    return false;
  }
  stopStream(state.screenStream);
  state.screenStream = null;
  updateLocalPreviews();
  try {
    const stream = await captureScreen();
    if (generation !== state.monitoringGeneration || state.finishedScreenVisible) { stopStream(stream); return false; }
    state.screenStream = stream;
    window.proctorDesktopMicrophone?.attach?.(stream);
    updateLocalPreviews();
    attachScreenTrackWatchers();
    setCheck('screenCheck', true, '屏幕采集：1080p/30fps 正常');
    return true;
  } catch (error) {
    if (generation !== state.monitoringGeneration || state.finishedScreenVisible) return false;
    setCheck('screenCheck', false, '屏幕检测：未获取画面');
    showError(error, '屏幕画面获取失败，请检查屏幕录制权限后重试');
    if (state.session) {
      await reportAlert('SCREEN_CAPTURE_LOST', 5, `电脑屏幕采集启动失败：${errorMessage(error)}`, true);
    }
    return false;
  }
}

async function ensureCameraCapture() {
  return ensureCaptureOnce('camera', acquireCameraCapture);
}

async function startOptionalCameraCapture() {
  const generation = state.monitoringGeneration, sessionId = state.session?.id;
  try {
    const ready = await ensureCameraCapture();
    if (!ready || generation !== state.monitoringGeneration || state.session?.id !== sessionId || state.finishedScreenVisible) return;
    startSegmentRecorders();
    void startRtmpStreams();
  } catch (error) { console.warn('[optional-camera]', errorMessage(error)); }
}

async function acquireCameraCapture(generation) {
  if (cameraCaptureLive()) return true;
  if (state.session && performance.now() < (state.cameraCaptureRetryAt || 0)) return false;
  stopStream(state.cameraStream);
  state.cameraStream = null;
  updateLocalPreviews();
  try {
    const stream = await tryScreenCapture('摄像头采集', () => navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: captureProfile.cameraWidth, max: captureProfile.cameraWidth },
        height: { ideal: captureProfile.cameraHeight, max: captureProfile.cameraHeight },
        frameRate: { ideal: captureProfile.cameraFrameRate, max: captureProfile.cameraFrameRate }
      },
      audio: false
    }));
    if (generation !== state.monitoringGeneration || state.finishedScreenVisible || state.session && !state.requirements?.requireFrontCamera) { stopStream(stream); return false; }
    state.cameraStream = stream;
    state.cameraCaptureRetryAt = 0;
    updateLocalPreviews();
    setCheck('cameraCheck', true, '摄像头采集：1080p/30fps 正常');
    return true;
  } catch (error) {
    if (generation !== state.monitoringGeneration || state.finishedScreenVisible) return false;
    state.cameraCaptureRetryAt = performance.now() + 15_000;
    updateLocalPreviews();
    setCheck('cameraCheck', null, '前置摄像头：不可用，已跳过');
    console.warn('[optional-camera]', errorMessage(error));
    return false;
  }
}

function setActionVisibility(platform, permissions, capabilities) {
  [
    'networkPermissionBtn',
    'screenPermissionBtn',
    'cameraPermissionBtn',
    'microphonePermissionBtn',
    'accessibilityPermissionBtn',
    'adminRelaunchBtn'
  ].forEach((id) => $(id).classList.add('hidden'));
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let capabilityPanelMarkup = '';
function renderCapabilityPanel(permissions, capabilities) {
  const rows = window.proctorPermissionRows(permissions, capabilities, {
    network: networkAccessOk(), networkDetail: networkAccessOk() ? '' : networkAccessDetail(),
    screen: screenCaptureLive() || screenAuthorized(permissions), screenDetail: screenPermissionDetail(permissions),
    camera: cameraAuthorized(permissions), cameraDetail: state.mediaProbeResults.camera?.reason,
    microphone: mediaAuthorized(permissions, 'microphone'), microphoneDetail: state.mediaProbeResults.microphone?.reason
  });
  state.allPermissionsGranted = rows.every((row) => row.optional || row.granted);
  const markup = rows.map((row) => {
    const busy = permissionRequestTarget === row.key;
    return `<div class="capability ${row.granted ? 'ok' : row.optional ? '' : 'bad'}${busy ? ' loading' : ''}" role="button" tabindex="0" aria-disabled="${Boolean(permissionRequestTarget)}" aria-busy="${busy}" data-permission="${escapeHtml(row.key)}"><strong>${escapeHtml(row.title)}</strong><span>${escapeHtml(row.label)}</span>${row.detail ? `<small>${escapeHtml(row.detail)}</small>` : ''}</div>`;
  }).join('');
  if (capabilityPanelMarkup !== markup) {
    $('capabilityPanel').innerHTML = markup;
    capabilityPanelMarkup = markup;
  }
  updateSetupButtons();
}

async function requestLocalNetworkPermission() {
  setCheck('serverCheck', null, '本地网络：正在请求访问监考服务器');
  const connected = await checkServerConnection();
  if (connected) return true;
  const permissions = await window.proctorApi.getSystemPermissionStatus().catch(() => null);
  if (permissions?.platform === 'darwin') {
    setPermissionHint('本地网络不可达。如果浏览器可访问服务器，请在系统设置 > 隐私与安全性 > 本地网络 中允许程序设计算法协会监考客户端，然后完全退出并重新打开客户端。');
    await window.proctorApi.openMacPrivacyPane('localNetwork').catch(() => false);
  }
  if (permissions?.platform === 'win32') {
    setPermissionHint('监考服务器不可达。请检查当前网络、防火墙和代理设置，并确认允许程序设计算法协会监考客户端访问局域网。');
    await window.proctorApi.openWindowsPrivacyPane('network').catch(() => false);
  }
  return false;
}

async function requestCameraPermission(permissions) {
  if (!permissions?.media || cameraAuthorized(permissions)) return true;
  setCheck('cameraCheck', null, '摄像头采集：正在申请摄像头权限');
  if (permissions.platform === 'darwin') {
    const granted = await window.proctorApi.askMacMediaAccess('camera').catch(() => false);
    if (!granted) await window.proctorApi.openMacPrivacyPane('camera').catch(() => false);
  }
  if (permissions.platform === 'win32') {
    await window.proctorApi.openWindowsPrivacyPane('camera').catch(() => false);
  }
  return false;
}

async function requestMicrophonePermission(permissions) {
  if (!permissions?.media || permissions.media.microphone === 'granted') return true;
  setPermissionHint('正在申请麦克风权限。有可用麦克风时采集声音，没有或未授权时可继续考试。');
  if (permissions.platform === 'darwin') {
    const granted = await window.proctorApi.askMacMediaAccess('microphone').catch(() => false);
    if (!granted) await window.proctorApi.openMacPrivacyPane('microphone').catch(() => false);
  }
  if (permissions.platform === 'win32') {
    await window.proctorApi.openWindowsPrivacyPane('microphone').catch(() => false);
  }
  return false;
}

async function requestScreenPermission(permissions) {
  state.screenCaptureProbe = await window.proctorApi.testScreenCapture().catch((error) => ({
    ok: false,
    sourceCount: 0,
    reason: errorMessage(error)
  }));
  if (screenAuthorized(permissions)) return true;
  setCheck('screenCheck', false, '屏幕检测：未获取画面');
  if (permissions?.platform === 'darwin') {
    setPermissionHint('正在打开屏幕录制权限设置。授权后请完全退出并重新打开客户端，再重新检测。');
    await window.proctorApi.openMacPrivacyPane('screen').catch(() => false);
  }
  return false;
}

async function requestAccessibilityPermission(permissions, capabilities) {
  if (accessibilityAuthorized(permissions, capabilities)) return true;
  setPermissionHint('正在申请辅助功能权限，用于识别切屏和活动窗口。授权后请完全退出并重新打开客户端。');
  const prompted = await window.proctorApi.promptMacAccessibility().catch(() => false);
  if (!prompted) await window.proctorApi.openMacPrivacyPane('accessibility').catch(() => false);
  return false;
}

async function requestRequiredPermissionsSequentially() {
  const networkOk = await requestLocalNetworkPermission();
  let permissions = await window.proctorApi.getSystemPermissionStatus();

  await requestCameraPermission(permissions);
  permissions = await window.proctorApi.getSystemPermissionStatus();
  await requestMicrophonePermission(permissions);
  permissions = await window.proctorApi.getSystemPermissionStatus();
  await requestScreenPermission(permissions);
  permissions = await window.proctorApi.getSystemPermissionStatus();
  const refreshed = await refreshPermissionStatus(networkOk ? '已逐项申请并检测权限。' : '本地网络仍不可达，请授权后重新检测。');
  permissions = refreshed.permissions;
  const capabilities = refreshed.capabilities;

  if (permissions.platform === 'darwin') {
    await requestAccessibilityPermission(permissions, capabilities);
  }
  if (permissions.platform === 'win32' && capabilities?.elevationStatus === 'unavailable') {
    $('adminRelaunchBtn').classList.add('hidden');
    setPermissionHint('暂时无法确认管理员权限。请重新检测，并确认安全软件允许客户端权限组件运行。');
  } else if (permissions.platform === 'win32' && capabilities && !capabilities.elevated) {
    $('adminRelaunchBtn').classList.remove('hidden');
    setPermissionHint('请关闭软件，右键点击客户端图标，选择“以管理员身份运行”后重新打开。');
  }

  return refreshed;
}

function permissionContextKey() {
  return `${state.serverUrl}:${state.monitoringGeneration}:${state.loginContextVersion}:${state.session?.id || ''}`;
}

function refreshPermissionStatus(extraMessage = '', reuseRecent = false) {
  const scope = permissionContextKey();
  const previous = state.permissionSnapshot;
  if (reuseRecent && state.permissionRefreshRequest?.scope !== scope && previous?.scope === scope && Date.now() - previous.checkedAt < 10_000 && networkAccessOk()
      && previous.capabilities?.peripheralsFingerprint && Array.isArray(previous.capabilities.vmSignals)) {
    return Promise.resolve(previous);
  }
  let request = state.permissionRefreshRequest;
  if (!request || request.scope !== scope) {
    request = { scope, promise: null };
    state.permissionRefreshRequest = request;
    request.promise = readPermissionStatus(scope).finally(() => {
      if (state.permissionRefreshRequest === request) state.permissionRefreshRequest = null;
    });
  }
  return request.promise.then(result => {
    if (extraMessage && scope === permissionContextKey()) setPermissionHint(extraMessage);
    return result;
  });
}

function permissionProbe(label, operation, timeoutMs = 15_000) {
  let timer;
  return Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
    timer = window.setTimeout(() => reject(new Error(`${label}检测超时，请稍后重试`)), timeoutMs);
  })]).finally(() => window.clearTimeout(timer));
}

async function readPermissionStatus(scope) {
  let host = '';
  try {
    host = new URL(state.serverUrl).hostname;
  } catch {
    host = '';
  }
  const recentFrame = state.screenCaptureProbe?.verifiedFrame && Date.now() - state.screenCaptureProbe.verifiedAt < 5000 ? state.screenCaptureProbe : null;
  const [permissions, scannedCapabilities, , screenProbe, domainStatus] = await Promise.all([
    permissionProbe('系统权限', () => window.proctorApi.getSystemPermissionStatus()),
    permissionProbe('系统组件', () => window.proctorApi.getSecurityCapabilities(host ? [host] : []), 30_000).catch(error => ({ diagnostic: errorMessage(error) })),
    checkServerConnection(),
    (recentFrame ? Promise.resolve(recentFrame) : permissionProbe('屏幕源', () => window.proctorApi.testScreenCapture())).catch(error => ({ ok: false, sourceCount: 0, reason: errorMessage(error) })),
    permissionProbe('网络采集', () => window.proctorApi.startNetworkDomainMonitor(), 30_000).catch(error => ({ state: 'unavailable', message: errorMessage(error) }))
  ]);
  if (scope !== permissionContextKey()) throw new Error('客户端状态已改变，请重新检测');
  const capabilities = scannedCapabilities && { ...scannedCapabilities,
    networkDomainStatus: domainStatus, networkScan: ['ready', 'limited'].includes(domainStatus.state) };
  setCheck(
    'serverCheck',
    networkAccessOk(),
    networkAccessOk()
      ? '本地网络：已授权，监考服务器可访问'
      : `本地网络：未授权或不可达；${networkAccessDetail()}`
  );
  state.screenCaptureProbe = (screenProbe.ok || (screenCaptureLive() && screenAuthorized(permissions))) && state.mediaReady && state.screenCaptureProbe?.verifiedFrame
    ? state.screenCaptureProbe : screenProbe;
  if (state.systemReady) {
    const missingSystem = window.proctorPermissionRows(permissions, capabilities, { network: networkAccessOk() })
      .some(row => !['screen', 'camera', 'microphone'].includes(row.key) && !row.granted);
    if (scannedCapabilities && !scannedCapabilities.diagnostic && (missingSystem || capabilities?.vmSignals?.length)) state.systemReady = false;
  }
  if (!state.screenCaptureProbe?.verifiedFrame || !screenAuthorized(permissions)) state.mediaReady = false;

  setActionVisibility(permissions.platform, permissions, capabilities);
  renderCapabilityPanel(permissions, capabilities);
  const snapshot = { scope, permissions, capabilities, checkedAt: Date.now() };
  state.permissionSnapshot = snapshot;
  return snapshot;
}

function refreshPermissionCards(message = '') {
  const scope = permissionContextKey();
  let request = state.permissionCardsRequest;
  if (!request || request.scope !== scope) {
    request = { scope, promise: null };
    state.permissionCardsRequest = request;
    request.promise = permissionProbe('设备权限状态', () => window.proctorApi.getSystemPermissionStatus(), 2_000)
      .then(permissions => {
        if (scope !== permissionContextKey()) return;
        const snapshot = state.permissionSnapshot;
        const capabilities = snapshot?.scope === scope ? snapshot.capabilities : null;
        if (snapshot?.scope === scope) snapshot.permissions = permissions;
        if (state.mediaReady && !screenAuthorized(permissions)) state.mediaReady = false;
        if (state.systemReady && permissions.platform === 'darwin' && permissions.accessibility === false) state.systemReady = false;
        setActionVisibility(permissions.platform, permissions, capabilities);
        renderCapabilityPanel(permissions, capabilities);
      }).finally(() => {
        if (state.permissionCardsRequest === request) state.permissionCardsRequest = null;
      });
  }
  return request.promise.then(() => {
    if (message && scope === permissionContextKey()) setPermissionHint(message);
  });
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(total / 3600)).padStart(2, '0');
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function displayName(candidate) {
  return candidate.teamName || candidate.name || candidate.examNumber;
}

function candidateInfo(candidate, roomName, memberName) {
  const name = candidate.name || memberName || candidate.teamName || '-';
  const teamFields = candidate.teamName ? `
    <span><small>队伍名称</small><b>${escapeHtml(candidate.teamName)}</b></span>
    <span><small>队伍成员</small><b title="${escapeHtml(candidate.teamMembers || '-')}">${escapeHtml(candidate.teamMembers || '-')}</b></span>
  ` : '';
  return `
    <span><small>考号</small><b>${escapeHtml(candidate.examNumber || '-')}</b></span>
    <span><small>姓名</small><b>${escapeHtml(name)}</b></span>
    <span><small>考室</small><b>${escapeHtml(roomName || '-')}</b></span>
    <span><small>座位号</small><b>${escapeHtml(candidate.seatNo || '-')}</b></span>
    ${teamFields}
  `;
}

async function detectSystemPermissions() {
  if (state.loginResetting || state.session) return false;
  const scope = permissionContextKey();
  const current = () => !state.loginResetting && !state.session && scope === permissionContextKey();
  state.systemReady = false;
  state.mediaReady = false;
  state.verifiedSystemStatus = null;
  permissionRefreshOnFocus = false;
  permissionWindowBlurred = false;
  clearTimeout(permissionFocusTimer);
  updateSetupButtons();
  setCheck('systemCheck', null, '系统检查：正在检测权限');
  setCheck('screenCheck', null, '屏幕检测：等待系统权限完成');
  setCheck('cameraCheck', null, '音视频设备：等待检测');
  const status = await refreshPermissionStatus('', true);
  if (!current()) throw new Error('客户端状态已改变，请重新检测');
  const { permissions, capabilities } = status;

  const missingSystem = window.proctorPermissionRows(permissions, capabilities, {
    network: networkAccessOk(), screen: false, camera: false, microphone: false
  }).filter(row => !['screen', 'camera', 'microphone'].includes(row.key) && !row.granted);
  if (missingSystem.length) {
    setCheck('systemCheck', false, `系统检查：${missingSystem.map(row => `${row.title}（${row.detail || row.label}）`).join('；')}`);
    return false;
  }

  if (permissions.platform === 'win32' && capabilities && !capabilities.elevated) {
    setCheck('systemCheck', false, capabilities.elevationStatus === 'unavailable'
      ? '系统检查：暂时无法确认管理员权限，请重新检测并检查安全软件'
      : '系统检查：请关闭软件，并使用“以管理员身份运行”重新启动');
    renderCapabilityPanel(permissions, capabilities);
    return false;
  }

  if (permissions.platform === 'darwin' && !accessibilityAuthorized(permissions, capabilities)) {
    setCheck('systemCheck', false, '系统检查：需要辅助功能权限');
    renderCapabilityPanel(permissions, capabilities);
    return false;
  }

  if (!networkAccessOk()) {
    setCheck('systemCheck', false, `系统检查：监考服务器不可达；${networkAccessDetail()}`);
    renderCapabilityPanel(permissions, capabilities);
    return false;
  }

  try {
    const info = await window.proctorApi.getDesktopInfo();
    if (!current()) throw new Error('客户端状态已改变，请重新检测');
    state.desktopInfo = info;
    configureCaptureProfile(state.desktopInfo.os);
    // These results already came from the successful capability probes. Full
    // allowlist/signature scans run in monitoring, not as an unused second pass.
    if (!capabilities?.peripheralsFingerprint || !Array.isArray(capabilities.vmSignals)) throw new Error('设备检测结果不完整');
    state.baselineFingerprint = capabilities.peripheralsFingerprint;
    if (capabilities.vmSignals.length) {
      showToast('检测到虚拟机环境，请使用符合考试要求的电脑或联系监考老师');
      setCheck('systemCheck', false, `系统检查：疑似虚拟机 ${capabilities.vmSignals.join('、')}`);
      renderCapabilityPanel(permissions, capabilities);
      return false;
    }
  } catch (error) {
    if (!current()) throw error;
    setCheck('systemCheck', false, `系统检查：失败 ${error.message}`);
    showError(error, '系统检测未完成，请重试或联系监考老师');
    renderCapabilityPanel(permissions, capabilities);
    return false;
  }

  if (!current()) throw new Error('客户端状态已改变，请重新检测');
  state.verifiedSystemStatus = { scope, permissions, capabilities };
  state.systemReady = true;
  const incomplete = [!capabilities?.processScan && '进程检测', !capabilities?.networkScan && '域名检测', !capabilities?.hardwareScan && '外设检测', !capabilities?.vmScan && '虚拟机检测', !capabilities?.activeWindow && '活动窗口检测'].filter(Boolean);
  setCheck('systemCheck', incomplete.length ? null : true, incomplete.length ? `系统检查：${incomplete.join('、')}不可用，详见权限列表` : '系统检查：基础检测可用，域名采集范围详见权限列表');
  renderCapabilityPanel(permissions, capabilities);
  updateSetupButtons();
  return true;
}

async function probeMediaDevice(target) {
  if (!['camera', 'microphone'].includes(target)) throw new Error('未知的设备检测项目');
  const scope = permissionContextKey();
  const key = `${scope}:${target}`;
  if (state.mediaProbeRequests.has(key)) return state.mediaProbeRequests.get(key);
  const current = () => scope === permissionContextKey() && !state.loginResetting && !state.session;
  const pending = (async () => {
    let stream = null, expired = false, timer;
    const label = target === 'camera' ? '摄像头' : '麦克风';
    try {
      const capture = navigator.mediaDevices.getUserMedia(target === 'camera' ? { video: true, audio: false } : { video: false, audio: true })
        .then(value => { if (expired || !current()) { stopStream(value); throw new Error('设备检测已过期，请重试'); } return value; });
      stream = await Promise.race([capture, new Promise((_, reject) => {
        timer = window.setTimeout(() => { expired = true; reject(new Error(`${label}检测超时，请完成系统授权或关闭占用设备的软件后重试`)); }, 12_000);
      })]);
      window.clearTimeout(timer);
      if (target === 'camera') await waitForVideoFrame(stream);
      else if (!stream.getAudioTracks().some(track => track.readyState === 'live' && track.enabled)) throw new Error('麦克风未提供可用音频轨道');
      if (!current()) throw new Error('客户端状态已改变，请重新检测');
      state.mediaProbeResults[target] = { scope, ok: true, observedAt: Date.now() };
      return true;
    } catch (error) {
      const details = ['NotFoundError', 'DevicesNotFoundError'].includes(error?.name) ? `${label}未连接或未被系统识别`
        : ['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(error?.name) ? `${label}未获授权，请点击对应权限卡片完成授权`
          : ['NotReadableError', 'TrackStartError', 'AbortError'].includes(error?.name) ? `${label}无法启动，请检查连接并关闭占用设备的软件`
            : errorMessage(error);
      if (current()) state.mediaProbeResults[target] = { ok: false, observedAt: Date.now(), reason: details };
      // Permission actions distinguish OS denials from occupied/missing
      // hardware. Keep that category when adding the readable explanation.
      const explained = new Error(details);
      if (typeof error?.name === 'string') explained.name = error.name;
      throw explained;
    } finally { window.clearTimeout(timer); stopStream(stream); }
  })();
  state.mediaProbeRequests.set(key, pending);
  try { return await pending; }
  finally { if (state.mediaProbeRequests.get(key) === pending) state.mediaProbeRequests.delete(key); }
}

async function detectMedia() {
  const scope = permissionContextKey();
  const system = state.verifiedSystemStatus;
  if (state.loginResetting || !state.systemReady || system?.scope !== scope || state.session) {
    setCheck('systemCheck', false, '系统检查：请先完成系统检测，考试期间不能重新执行登录检测');
    updateSetupButtons();
    return false;
  }

  const current = () => !state.loginResetting && !state.session && scope === permissionContextKey();
  stopStream(state.cameraStream);
  stopStream(state.screenStream);
  state.cameraStream = null;
  state.screenStream = null;
  state.mediaReady = false;
  updateLocalPreviews();
  updateSetupButtons();

  setCheck('screenCheck', null, '屏幕检测：正在检测');
  setCheck('cameraCheck', null, '音视频设备：正在检测');
  const screenProbe = await probeScreenCaptureFrame();
  if (!current()) throw new Error('客户端状态已改变，请重新检测');
  state.screenCaptureProbe = screenProbe;
  const screenOk = screenProbe.ok === true;
  // OS permission flags do not prove that hardware is still connected or
  // available. Exercise real capture on every login, including after a test.
  let cameraOk = false, microphoneOk = false;
  for (const target of ['camera', 'microphone']) {
    if (!current()) throw new Error('客户端状态已改变，请重新检测');
    const previous = state.mediaProbeResults[target];
    try {
      if (previous?.scope !== scope || !previous.ok || Date.now() - previous.observedAt >= 10_000) await probeMediaDevice(target);
      if (target === 'camera') cameraOk = true; else microphoneOk = true;
    }
    catch { /* Optional device failures remain visible in the permission cards. */ }
  }
  if (!current()) throw new Error('客户端状态已改变，请重新检测');
  // Front camera and microphone are optional in every room. Keep their real
  // probe results for diagnostics; only screen readiness gates media setup.
  state.mediaReady = screenOk;
  setCheck('screenCheck', screenOk, screenOk ? '屏幕检测：已获取画面' : `屏幕检测：${state.screenCaptureProbe.reason || '未获取画面'}`);
  setCheck('cameraCheck', true, [
    cameraOk ? '前置摄像头：实测通过' : '前置摄像头：不可用，已跳过',
    microphoneOk ? '麦克风：实测通过' : '麦克风：不可用，已跳过'
  ].join('；'));
  // Read OS flags again after device prompts without repeating the network,
  // hardware and VM checks that passed in this setup session.
  await refreshPermissionCards().catch(() => {
    if (current()) renderCapabilityPanel(system.permissions, system.capabilities);
  });
  if (!current()) throw new Error('客户端状态已改变，请重新检测');
  updateSetupButtons();
  return state.mediaReady;
}

async function requestDesktopPair() {
  if (state.loginResetting) throw new Error('正在清理上次登录，请稍后重试');
  const scope = permissionContextKey();
  const activeSession = () => state.session && state.session.status !== 'FINISHED';
  const current = () => !state.loginResetting && scope === permissionContextKey() && !activeSession();
  if (activeSession()) throw new Error('已有考试会话，请先结束当前会话');
  if (!state.systemReady || state.verifiedSystemStatus?.scope !== scope) throw new Error('请返回检测页完成系统检测');
  if (!state.mediaReady || !state.screenCaptureProbe?.verifiedFrame || !state.desktopInfo) throw new Error('请返回检测页完成屏幕与音视频检测');
  const permissions = await window.proctorApi.getSystemPermissionStatus();
  if (!current()) throw new Error('客户端状态已改变，请重新生成登录二维码');
  if (!state.systemReady || permissions?.platform === 'darwin' && permissions.accessibility === false) {
    state.systemReady = false;
    state.mediaReady = false;
    throw new Error('系统权限已变化，请返回检测页重新检测');
  }
  if (!screenAuthorized(permissions) || ['denied', 'restricted'].includes(permissions?.media?.screen)) {
    state.mediaReady = false;
    throw new Error('屏幕录制权限已变化，请返回检测页重新检测');
  }
  const fingerprint = await window.proctorApi.confirmPeripheralBaseline();
  if (!current()) throw new Error('客户端状态已改变，请重新生成登录二维码');
  if (!/^(?:usb-v[456]|mac-usb-v3):[0-9a-f]{64}$/.test(fingerprint)) throw new Error('设备检测未完成，请重新检测');
  state.baselineFingerprint = fingerprint;
  const pair = await api('/api/client/pair', {
    method: 'POST',
    body: JSON.stringify({
      ...state.desktopInfo,
      screenOk: true,
      desktopCameraOk: state.mediaProbeResults.camera?.ok === true && !['denied', 'restricted'].includes(permissions?.media?.camera),
      peripheralsFingerprint: fingerprint
    })
  });
  if (!current()) throw new Error('客户端状态已改变，请重新生成登录二维码');
  if (!pair.pollToken) throw new Error('服务器缺少安全配对凭证，请更新监考后台');
  state.pairPollContext = null;
  state.pairPollBusy = false;
  state.pairCode = pair.pairCode;
  state.pairPollToken = pair.pollToken;
  return pair;
}

async function enterLogin() {
  if (state.clientUpdate.phase !== 'current' && !(await ensureLatestClient())) return;
  clearInterval(state.pairTimer);
  $('loginStatus').textContent = '';
  $('credentialForm').classList.add('hidden');
  state.loginStepReached = true;
  selectLoginMethod('qr');
  updateSetupButtons();
  setOnly('loginPanel');
  await createPair({ versionChecked: true });
}

async function createPair({ versionChecked = false } = {}) {
  if (!versionChecked && state.clientUpdate.phase !== 'current' && !(await ensureLatestClient())) return;
  $('loginStatus').textContent = '';
  state.credentialMaterials = false;
  let pair;
  try {
    pair = await requestDesktopPair();
  } catch (error) {
    if (/下载最新版客户端|请先将监考客户端更新/.test(errorMessage(error))) await ensureLatestClient('retry');
    throw error;
  }
  await showPair(pair);
}

async function showPair(pair, credentialTicket = '') {
  const contextVersion = state.loginContextVersion, serverUrl = state.serverUrl, pollToken = state.pairPollToken;
  const current = () => !state.loginResetting && contextVersion === state.loginContextVersion && serverUrl === state.serverUrl
    && pair.pairCode === state.pairCode && pollToken === state.pairPollToken && !state.session && !state.finishedScreenVisible;
  if (!current()) return;
  $('pairTitle').textContent = credentialTicket ? '完成第二机位材料' : '二维码登录';
  $('pairCode').textContent = pair.pairCode;
  $('pairHint').textContent = `有效期至 ${new Date(pair.expiresAt).toLocaleTimeString()}`;
  $('refreshPairBtn').classList.toggle('hidden', Boolean(credentialTicket));
  selectLoginMethod('qr');
  setOnly('loginPanel');
  const pairQr = $('pairQr');
  pairQr.onerror = null;
  pairQr.removeAttribute('src');
  $('pairStatus').textContent = '正在生成登录二维码';
  clearInterval(state.pairTimer);
  state.pairTimer = window.setInterval(pollPair, 2500);
  const showQrFailure = (error) => {
    if (!current()) return;
    console.error('登录二维码生成失败', error);
    pairQr.onerror = null;
    pairQr.removeAttribute('src');
    $('pairStatus').textContent = credentialTicket || pair.recoverySecret
      ? '二维码暂时无法显示，请返回后重新登录。'
      : '二维码暂时无法显示，可在考生网页输入上方 6 位配对码，或重试刷新二维码。';
  };
  try {
    if (!mobileWebsiteOrigin()) throw new Error('无法确定考生浏览器页面地址');
    const candidateUrl = new URL(mobileWebsiteUrl());
    candidateUrl.searchParams.set('apiBase', mobileApiBase());
    candidateUrl.searchParams.set('pairCode', pair.pairCode);
    if (pair.recoverySecret) { candidateUrl.searchParams.set('reconnect', '1'); candidateUrl.hash = new URLSearchParams({ recoverySecret: pair.recoverySecret }).toString(); }
    if (pair.qrLoginSecret) candidateUrl.hash = new URLSearchParams({ testSecret: pair.qrLoginSecret }).toString();
    if (credentialTicket) candidateUrl.hash = new URLSearchParams({ credentialTicket }).toString();
    const dataUrl = await window.proctorApi.createQrDataUrl(candidateUrl.toString());
    if (!current()) return;
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) throw new Error('二维码图像数据无效');
    pairQr.onerror = () => showQrFailure(new Error('二维码图像无法加载'));
    pairQr.src = dataUrl;
    $('pairStatus').textContent = credentialTicket ? '账号密码已验证。所在考室要求第二机位，请扫码拍摄并提交审核材料。' : '请使用手机扫码，登录方式将按考生所在考室设置校验。';
  } catch (error) {
    showQrFailure(error);
  }
}

async function submitCredentialLogin() {
  if (state.clientUpdate.phase !== 'current' && !(await ensureLatestClient())) return;
  if (!$('credentialForm').reportValidity()) return;
  const pair = await requestDesktopPair();
  const result = await api('/api/client/credential-login', {
    method: 'POST', body: JSON.stringify({
      pairCode: pair.pairCode, examCode: $('loginExamCode').value.trim(),
      examNumber: $('loginExamNumber').value.trim(), password: $('loginPassword').value
    })
  });
  $('loginPassword').value = '';
  if (result.requiresSecondCamera) {
    state.credentialMaterials = true;
    await showPair(pair, result.credentialTicket);
  } else {
    clearInterval(state.pairTimer);
    state.pairTimer = window.setInterval(pollPair, 2500);
    await pollPair();
  }
}

async function pollPair() {
  if (state.loginResetting || !state.pairCode || !state.pairPollToken || !state.desktopInfo || state.pairPollBusy) return;
  const pairCode = state.pairCode, pollToken = state.pairPollToken, serverUrl = state.serverUrl;
  const contextVersion = state.loginContextVersion;
  const context = { pairCode, pollToken, serverUrl };
  state.pairPollContext = context;
  state.pairPollBusy = true;
  try {
    const result = await api(`/api/client/pair?deviceId=${encodeURIComponent(state.desktopInfo.deviceId)}&pairCode=${encodeURIComponent(pairCode)}`, { headers: { 'x-proctor-pair-poll-token': pollToken } });
    if (contextVersion !== state.loginContextVersion || state.pairCode !== pairCode || state.pairPollToken !== pollToken || state.serverUrl !== serverUrl) return;
    lastPairError = '';
    const login = result.testLogin || result.loginRequest;
    if (!login) return;
    if (login.status === 'REJECTED') {
      const reason = login.rejectReason || '登录请求未通过，请核对信息后重新登录。';
      // Clear the session object as well as its timers/tokens. Otherwise setup
      // still sees an active old login and every new environment check fails.
      await resetWaitingLogin(reason);
      setPermissionHint(reason);
      showToast(reason);
      return;
    }
    if (result.desktopSessionToken) {
      state.sessionToken = result.desktopSessionToken;
      state.sessionServerOrigin = new URL(serverUrl).origin;
      state.sessionRevoked = false;
    }
    if (login.session && login.status !== 'REJECTED' && (!state.sessionToken || state.sessionServerOrigin !== new URL(serverUrl).origin)) {
      throw new Error('正在重新获取登录凭据，请稍候');
    }
    acceptSessionSnapshot(login.session);
    if (state.session?.status === 'FINISHED') {
      await showFinishedScreen('本场考试已结束，无法再次进入。');
      return;
    }
    state.loginRequest = result.testLogin ? null : login;
    state.candidate = login.candidate;
    if (state.exam?.id !== login.exam.id || !(Date.parse(state.exam.updatedAt) > Date.parse(login.exam.updatedAt))) state.exam = login.exam;
    // Once monitoring starts, its serialized heartbeat owns policy refreshes.
    // A slower pair poll must not restore older camera/recording requirements.
    if (!state.heartbeatTimer || state.monitoringSessionId !== login.session?.id) {
      state.requirements = login.requirements || {
        requireFrontCamera: login.exam.requireFrontCamera === true,
        requireSecondCamera: login.exam.requireMiniProgram === true
      };
    }
    $('pairStatus').textContent = result.testLogin ? '登录成功，正在进入' : '登录请求已提交，等待监考审核';
    $('waitingHint').textContent = state.requirements.requireFrontCamera
      ? '正在采集电脑屏幕；前置摄像头可用时自动采集并推流，录像按考试设置保存。请勿触碰显示器及电脑。'
      : '正在采集电脑屏幕，并上传请求登录阶段录像。请勿触碰显示器及电脑。';
    if (!result.testLogin) setOnly('waitingPanel');
    await configureContestBrowser();
    if (contextVersion !== state.loginContextVersion || state.pairCode !== pairCode || state.pairPollToken !== pollToken || state.serverUrl !== serverUrl || state.finishedScreenVisible) return;
    watchScreenControl();
    if (state.session?.approvedAt && ['APPROVED', 'IN_EXAM', 'LOCKED'].includes(state.session.status)) {
      await enterApproved();
      if (contextVersion !== state.loginContextVersion || state.finishedScreenVisible || !state.session) return;
      clearInterval(state.pairTimer);
      try {
        await startSubmittedMonitoring(state.session, state.requirements);
      } catch (error) {
        showError(error, '监考采集启动未完成，正在自动重试');
        window.setTimeout(() => {
          if (state.session?.id === login.session.id && !state.heartbeatTimer) {
            void startSubmittedMonitoring(login.session, state.requirements).catch((retryError) => {
              showError(retryError, '监考采集暂未恢复，请联系监考老师');
            });
          }
        }, 3000);
      }
    } else if (login.session) {
      await startSubmittedMonitoring(login.session, state.requirements);
    }
  } catch (error) {
    if (contextVersion !== state.loginContextVersion || state.pairCode !== pairCode || state.pairPollToken !== pollToken || state.serverUrl !== serverUrl) return;
    if (/\[(?:PAIRING_EXPIRED|PAIRING_INVALID)\]/.test(errorMessage(error))) {
      const message = errorMessage(error).replace(/\[(?:PAIRING_EXPIRED|PAIRING_INVALID)\]\s*/, '');
      if (state.session || state.loginRequest || state.credentialMaterials) {
        await resetWaitingLogin(message);
        setPermissionHint(message);
      } else {
        clearInterval(state.pairTimer);
        state.pairTimer = 0;
        state.pairCode = '';
        state.pairPollToken = '';
        $('pairCode').textContent = '------';
        $('pairQr').onerror = null;
        $('pairQr').removeAttribute('src');
        $('pairHint').textContent = '';
        $('pairStatus').textContent = message;
      }
      return;
    }
    if (lastPairError !== errorMessage(error)) showError(error, '登录后的考试页面暂未加载，正在自动重试');
    lastPairError = errorMessage(error);
  } finally {
    if (state.pairPollContext === context) { state.pairPollBusy = false; state.pairPollContext = null; }
  }
}

async function startSubmittedMonitoring(session, requirements) {
  const contextVersion = state.loginContextVersion, serverUrl = state.serverUrl;
  const alreadyMonitoring = state.session?.id === session.id && state.heartbeatTimer;
  acceptSessionSnapshot(session);
  if (state.session?.status === 'FINISHED' || state.finishedScreenVisible) return;
  watchScreenControl();
  if (!alreadyMonitoring) state.requirements = requirements || state.requirements;
  if (state.candidate) $('candidateInfo').innerHTML = candidateInfo(state.candidate, state.requirements?.roomName, state.session?.memberName);
  updateLocalPreviews();
  if (alreadyMonitoring) return;
  await saveRendererRecovery();
  if (contextVersion !== state.loginContextVersion || serverUrl !== state.serverUrl || state.session?.id !== session.id || state.finishedScreenVisible) return;
  if (state.monitoringStarting && state.monitoringSessionId === session.id) return;

  state.monitoringStarting = true;
  state.monitoringSessionId = session.id;
  const generation = ++state.monitoringGeneration;
  state.heartbeatSnapshot = null;
  state.heartbeatSnapshotRequest = null;
  state.peripheralSnapshot = null;
  state.peripheralSnapshotRequest = null;
  state.peripheralSnapshotSchedule = null;
  state.usbEventSnapshot = null;
  state.usbEventRequest = null;
  let screenOk = false;
  try {
    // Keep the authenticated connection alive while devices or drivers are
    // still opening. Capture readiness is reported after this setup completes.
    await startHeartbeat(generation);
    if (generation !== state.monitoringGeneration || state.finishedScreenVisible) return;
    screenOk = await ensureScreenCapture();
    if (generation !== state.monitoringGeneration || state.finishedScreenVisible) return;
    void window.proctorDesktopMicrophone?.acquire?.();
    if (state.requirements?.requireFrontCamera) void startOptionalCameraCapture();
    else {
      stopStream(state.cameraStream);
      state.cameraStream = null;
      updateLocalPreviews();
    }
    if (generation !== state.monitoringGeneration || state.finishedScreenVisible) return;
    startSegmentRecorders();
    // WebRTC 推流异步启动，不阻塞心跳上报。
    void startRtmpStreams();
    setCheck('screenCheck', screenCaptureLive() ? true : screenOk, screenCaptureLive() ? state.requirements?.isPublicTest ? '屏幕检测：正在进行测试推流，不保存录像' : '屏幕检测：1080p/30fps 实时采集中，录像按考试设置保存' : '屏幕检测：等待重新采集');
    if (state.requirements?.requireFrontCamera) setCheck('cameraCheck', cameraCaptureLive() ? true : null, cameraCaptureLive() ? '前置摄像头：已获取画面' : '前置摄像头：未获取画面，不影响继续考试');
  } finally {
    if (generation === state.monitoringGeneration) state.monitoringStarting = false;
  }

  if (screenOk) {
    setCheck('screenCheck', true, '屏幕采集：正在推流到监考端');
  } else {
    warnCandidate('电脑屏幕采集启动失败，已上报监考老师。请检查屏幕录制权限或联系监考老师。');
  }
}

function resetWaitingLogin(message) {
  if (state.loginResetPromise) return state.loginResetPromise;
  // Invalidate every old async branch before the first IPC/network await.
  state.loginContextVersion += 1;
  state.loginResetting = true;
  updateSetupButtons();
  const reset = clearWaitingLogin(message).finally(() => {
    if (state.loginResetPromise === reset) {
      state.loginResetPromise = null;
      state.loginResetting = false;
      updateSetupButtons();
    }
  });
  state.loginResetPromise = reset;
  return reset;
}

async function clearWaitingLogin(message) {
  $('app').inert = false;
  permissionRefreshOnFocus = false;
  permissionWindowBlurred = false;
  lastPermissionTarget = '';
  clearTimeout(permissionFocusTimer);
  clearInterval(state.clockTimer);
  state.clockTimer = 0;
  clearInterval(state.pairTimer);
  state.pairTimer = 0;
  stopRecorders();
  stopMonitoringTimers();
  state.recoveryPayload = undefined;
  await window.proctorApi.saveRendererRecovery?.(null).catch(error => console.warn('[renderer-recovery-clear]', errorMessage(error)));
  await window.proctorApi.setWindowMode('setup').catch(() => {});
  await window.proctorApi.releaseScreenControl().catch(() => {});
  state.sessionToken = '';
  state.sessionServerOrigin = '';
  state.pairPollToken = '';
  state.pairPollContext = null;
  state.pairPollBusy = false;
  state.contestLoadGeneration++;
  state.nativeContestScope = '';
  state.nativeBrowserPolicy = '';
  resetBrowserLogin();
  resetBrowserTabs();
  await window.proctorApi.setContestScope('', '').catch(() => {});
  state.session = null;
  state.loginRequest = null;
  state.candidate = null;
  state.exam = null;
  state.requirements = null;
  state.monitorPreviewHidden = false;
  state.contestPageLoaded = false;
  state.contestPageLoading = false;
  state.contestPageRetryAt = 0;
  state.finishedScreenVisible = false;
  state.pairCode = '';
  state.systemReady = false;
  state.mediaReady = false;
  state.verifiedSystemStatus = null;
  state.permissionSnapshot = null;
  state.mediaProbeResults = {};
  state.screenCaptureProbe = null;
  state.loginStepReached = false;
  state.credentialMaterials = false;
  $('pairCode').textContent = '------';
  $('pairQr').onerror = null;
  $('pairQr').removeAttribute('src');
  $('pairStatus').textContent = message || '登录请求已取消';
  $('waitingHint').textContent = '请勿触碰显示器及电脑。审核通过后将显示考试信息。';
  $('rejectBox').classList.add('hidden');
  $('rejectBox').textContent = '';
  setOnly('setupPanel');
  updateSetupButtons();
}

// 不论是考生确认、监考老师强制结束还是到时自动结束，都进入同一终态页面。
async function showFinishedScreen(message) {
  if (state.finishedScreenVisible) return;
  state.finishedScreenVisible = true;
  $('app').inert = false;
  state.loginContextVersion += 1;
  if (state.session) state.session = { ...state.session, status: 'FINISHED' };
  clearInterval(state.clockTimer);
  state.clockTimer = 0;
  clearInterval(state.pairTimer);
  state.pairTimer = 0;
  stopRecorders();
  stopMonitoringTimers();
  state.recoveryPayload = undefined;
  await window.proctorApi.saveRendererRecovery?.(null).catch(error => console.warn('[renderer-recovery-clear]', errorMessage(error)));
  await window.proctorApi.stopRtmpStreams().catch(() => {});
  await window.proctorApi.stopRtmpPipes().catch(() => {});
  state.loginRequest = null;
  state.requirements = null;
  state.monitorPreviewHidden = false;
  state.contestPageLoaded = false;
  state.contestPageLoading = false;
  state.contestPageRetryAt = 0;
  state.pairCode = '';
  state.rtmpStreamingChannels = new Set();
  state.rtmpFps = {};
  state.rtmpWriteFailures = {};
  state.rtmpStreaming = false;
  state.contestLoadGeneration++;
  state.nativeContestScope = '';
  state.nativeBrowserPolicy = '';
  resetBrowserLogin();
  resetBrowserTabs();
  $('ojView').src = 'about:blank';
  await window.proctorApi.setContestScope('', '').catch(() => {});
  $('lockPanel').classList.add('hidden');
  $('finishConfirmModal').classList.add('hidden');
  $('finishedMessage').textContent = message || '本场考试已经结束，无法再次进入。';
  setOnly('finishedPanel');
  await window.proctorApi.setWindowMode('setup').catch(() => {});
}

async function cancelLoginRequest() {
  const sessionId = state.session?.id;
  const loginRequestId = state.loginRequest?.id;
  if (!sessionId && !loginRequestId) {
    await resetWaitingLogin('登录请求已取消');
    return;
  }
  await api('/api/client/login-request/cancel', {
    method: 'POST',
    body: JSON.stringify({ sessionId, loginRequestId })
  });
  await resetWaitingLogin('登录请求已取消，可重新生成二维码');
}

async function enterApproved() {
  $('testDisconnectBtn').classList.toggle('hidden', !state.requirements?.isPublicTest);
  $('testStreamStatus').classList.toggle('hidden', !state.requirements?.isPublicTest);
  state.finishedScreenVisible = false;
  setOnly('examPanel');
  $('candidateInfo').innerHTML = candidateInfo(state.candidate, state.requirements?.roomName, state.session?.memberName);
  $('examName').textContent = state.exam.name;
  $('novaJudgeWaiting').classList.toggle('hidden', !isBrowserExam());
  $('ojView').classList.toggle('hidden', isBrowserExam());
  if (isBrowserExam()) {
    $('novaJudgeLoginStatus').textContent = isHydroBrowserExam() ? '正在自动登录 HydroOJ，请稍等' : '正在自动登录NovaJudge 请稍等';
    $('examBrowserLoginProgress').textContent = '';
    showBrowserLogin('waiting');
  }
  state.ojLoginRetryId = '';
  $('rulesBox').textContent = isBrowserExam() || state.requirements?.isPublicTest ? state.exam.rules : `${state.exam.rules || '请遵守考试规则，独立完成答题。'}\n\n请在考试网页查看题目、提交答案和查看排行榜。`;
  state.contestPageLoaded = false;
  state.contestPageLoading = false;
  state.contestPageRetryAt = 0;
  updateLocalPreviews();
  installWebviewGuards();
  startClock();
  openContestHome();
}

function resetBrowserLogin() {
  state.contestLoadGeneration++;
  state.browserLogin = null;
  state.contestPageLoading = false;
  state.contestPageLoaded = false;
  state.contestPageRetryAt = 0;
  state.contestPageFailures = 0;
}

function ensureBrowserLogin() {
  if (state.browserLogin) return state.browserLogin.promise;
  const sessionId = state.session.id;
  const scope = state.nativeContestScope;
  const loginRequest = { promise: null, target: '' };
  const current = () => state.browserLogin === loginRequest && state.session?.id === sessionId
    && state.nativeContestScope === scope && !state.session.lockdown && !state.loginResetting && !state.finishedScreenVisible;
  loginRequest.promise = (async () => {
    $('examBrowserLoginProgress').textContent = '正在登录答题平台…';
    const login = await api('/api/client/oj-cookie', { method: 'POST', body: JSON.stringify({ sessionId }) });
    if (!current()) throw new Error('当前考试登录状态已变化');
    const target = await (isHydroBrowserExam() ? window.proctorApi.installHydroBrowserLogin(login) : window.proctorApi.installNovaJudgeLogin(login));
    if (!current()) throw new Error('当前考试登录状态已变化');
    loginRequest.target = target;
    $('examBrowserLoginProgress').textContent = '已登录答题平台。确认开始考试后打开答题页面。';
    return target;
  })().catch(error => {
    if (state.browserLogin === loginRequest) state.browserLogin = null;
    throw error;
  });
  state.browserLogin = loginRequest;
  return loginRequest.promise;
}

function browserLoginError(error, generation, started) {
  if (errorMessage(error).includes('[OJ_LOGIN_REJECTED]')) {
    state.contestPageRetryAt = Infinity;
    const message = errorMessage(error).split('[OJ_LOGIN_REJECTED]').pop().trim();
    $('examBrowserLoginProgress').textContent = message;
    showError(new Error(message));
  } else {
    scheduleContestPageRetry(generation);
    $('examBrowserLoginProgress').textContent = '答题平台连接暂时失败，正在重试。';
  }
  showBrowserLogin(started ? 'failed' : 'waiting');
}

function scheduleContestPageRetry(generation = state.contestLoadGeneration) {
  if (state.contestPageRetryAt === Infinity) return;
  if (state.contestFailureGeneration === generation) return;
  state.contestFailureGeneration = generation;
  state.contestPageFailures = Math.min(state.contestPageFailures + 1, 5);
  state.contestPageRetryAt = performance.now() + Math.min(30_000, 3000 * 2 ** (state.contestPageFailures - 1)) * (0.75 + Math.random() * 0.5);
}

function openContestHome() {
  if (!state.exam || !state.session || state.loginResetting || state.finishedScreenVisible) return;
  const browser = isBrowserExam();
  const started = state.session.status === 'IN_EXAM' && Boolean(state.session.startedAt);
  if (browser && ((!started && state.session.status !== 'APPROVED') || state.session.lockdown || !state.nativeContestScope)) return;
  const url = contestWebsiteUrl();
  if (!url) {
    $('examStatus').textContent = '比赛网页地址未配置，请在客户端 config.js 中配置 PROCTOR_CLIENT_WEB_URL。';
    return;
  }
  if (state.contestPageLoading || state.contestPageLoaded || performance.now() < state.contestPageRetryAt || (browser && !started && state.browserLogin?.target)) return;
  const generation = ++state.contestLoadGeneration;
  const sessionId = state.session.id;
  const current = () => generation === state.contestLoadGeneration && state.session?.id === sessionId
    && !state.loginResetting && !state.finishedScreenVisible;
  $('examStatus').textContent = browser ? `正在连接 ${isHydroBrowserExam() ? 'HydroOJ' : 'NovaJudge'} 比赛` : '已打开比赛网页。';
  if (browser && !started) {
    state.contestPageLoading = true;
    void ensureBrowserLogin().then(() => {
      if (current()) state.contestPageRetryAt = 0;
    }).catch(error => {
      if (current() && !state.session.lockdown) browserLoginError(error, generation, false);
    }).finally(() => {
      if (!current()) return;
      state.contestPageLoading = false;
      if (state.session.status === 'IN_EXAM' && state.browserLogin?.target) openContestHome();
    });
    return;
  }
  if (browser) {
    showBrowserLogin('loading');
  }
  const visibleUrl = new URL(url);
  visibleUrl.search = '';
  visibleUrl.hash = '';
  $('browserUrl').textContent = visibleUrl.toString();
  $('browserUrl').title = visibleUrl.toString();
  const view = $('ojView');
  const extraHeaders = [
    'X-Proctor-Client: desktop',
    `X-Proctor-Session-Token: ${state.sessionToken}`,
    ''
  ].join('\r\n');
  state.contestPageLoading = true;
  const waitForAttached = () => new Promise((resolve, reject) => {
    let attempts = 0;
    const check = () => {
      if (!current()) {
        resolve();
        return;
      }
      attempts += 1;
      try {
        if (typeof view.getWebContentsId !== 'function' || view.getWebContentsId() > 0) {
          resolve();
          return;
        }
      } catch {
        // The element is visible before Electron has attached its guest contents.
      }
      if (attempts >= 40) {
        reject(new Error('考试页面容器尚未准备完成'));
        return;
      }
      window.setTimeout(check, 50);
    };
    window.requestAnimationFrame(check);
  });
  view.classList.remove('hidden');
  const loading = waitForAttached().then(async () => {
    if (!current()) return;
    let target = url;
    if (browser) {
      target = await ensureBrowserLogin();
      if (!current() || state.session.status !== 'IN_EXAM' || state.session.lockdown) return;
      await window.proctorApi.setExamBrowserOpen(true);
    }
    if (!current()) return;
    const restoreLegacyDrafts = state.session?.status === 'IN_EXAM' && Boolean(state.session.startedAt) && !state.session.lockdown;
    const navigation = typeof view.loadURL === 'function'
      ? view.loadURL(target, browser ? {} : { extraHeaders, restoreLegacyDrafts })
      : Promise.resolve().then(() => { view.src = target; });
    let timer;
    try {
      return await Promise.race([navigation, new Promise((_, reject) => {
        timer = window.setTimeout(() => {
          if (current()) view.stop?.();
          reject(new Error('考试页面加载超时，正在等待重连'));
        }, 45_000);
      })]);
    } finally { window.clearTimeout(timer); }
  });
  Promise.resolve(loading)
    .then(() => {
      if (!current() || (browser && (state.session.status !== 'IN_EXAM' || state.session.lockdown))) return;
      state.contestPageLoaded = true;
      state.contestPageFailures = 0;
      if (browser) {
        if (!state.browserTabs.length) {
          const tab = { view, url: targetBrowserUrl(view, url), label: '比赛主页', loaded: true, history: [], historyIndex: -1 };
          state.browserTabs = [tab];
          state.activeBrowserTab = tab;
          updateBrowserTabLocation(tab, tab.url);
        }
        showBrowserLogin('ready');
        renderBrowserTabs();
      }
      state.contestPageRetryAt = 0;
      view.setZoomFactor?.(state.browserZoomFactor);
    })
    .catch((error) => {
      if (!current()) return;
      state.contestPageLoaded = false;
      if (browser) browserLoginError(error, generation, true);
      else scheduleContestPageRetry(generation);
      if (!browser) showError(error, '考试页面暂时无法打开，正在自动重试');
    })
    .finally(() => { if (current()) state.contestPageLoading = false; });
}

function refreshContestPage() {
  // While native login or navigation is in progress, the guest can still
  // report about:blank. Reuse that load instead of starting another login.
  if (state.contestPageLoading || state.loginResetting || state.finishedScreenVisible) return;
  const view = state.activeBrowserTab?.view || $('ojView');
  const tab = state.activeBrowserTab;
  const currentUrl = targetBrowserUrl(view);
  if (currentUrl && currentUrl !== 'about:blank' && browserNavigationAllowed(currentUrl)) {
    if (tab && isElectronHydroPdfStorage(view, currentUrl)) void loadBrowserTab(tab);
    else view.reload();
    return;
  }
  state.contestPageLoaded = false;
  state.contestPageRetryAt = 0;
  openContestHome();
}

function targetBrowserUrl(view, fallback = '') {
  try {
    const url = view.getURL();
    return url && url !== 'about:blank' ? url : fallback;
  } catch { return fallback; }
}

function isElectronHydroPdfStorage(view, url) {
  if (!isHydroBrowserExam() || view.tagName !== 'WEBVIEW') return false;
  try {
    const target = new URL(url);
    return target.origin === new URL(state.exam.platformBaseUrl).origin && target.pathname.startsWith('/fs/');
  } catch { return false; }
}

function renderBrowserTabs() {
  const list = $('examBrowserTabList');
  const currentItems = new Set();
  for (const tab of state.browserTabs) {
    if (!tab.controls) {
      const item = document.createElement('div');
      item.className = 'examBrowserTab';
      const select = document.createElement('button');
      select.type = 'button';
      select.setAttribute('role', 'tab');
      select.addEventListener('click', () => void activateBrowserTab(tab));
      const close = document.createElement('button');
      close.type = 'button';
      close.textContent = '×';
      close.addEventListener('click', () => closeBrowserTab(tab));
      item.append(select, close);
      tab.controls = { item, select, close };
      list.append(item);
    }
    const { item, select, close } = tab.controls;
    currentItems.add(item);
    select.setAttribute('aria-selected', String(tab === state.activeBrowserTab));
    if (select.textContent !== tab.label) select.textContent = tab.label;
    select.title = tab.label;
    close.setAttribute('aria-label', `关闭 ${tab.label}`);
    close.disabled = state.browserTabs.length === 1;
  }
  for (const item of Array.from(list.children)) {
    if (!currentItems.has(item)) item.remove();
  }
  $('examBrowserNewTab').disabled = state.browserTabs.length >= 16;
  $('examBrowserDuplicateTab').disabled = state.browserTabs.length >= 16;
}

function updateBrowserTabLocation(tab, url, label) {
  if (!url || url === 'about:blank' || !browserNavigationAllowed(url)) return;
  // The main process sends the stable competition address once the redirect
  // is verified. Signed storage URLs cannot be loaded on their own.
  if (isElectronHydroPdfStorage(tab.view, url)) return;
  tab.url = url;
  if (tab.history[tab.historyIndex] !== url) {
    tab.history.splice(tab.historyIndex + 1, Infinity, url);
    if (tab.history.length > 60) tab.history.shift();
    tab.historyIndex = tab.history.length - 1;
  }
  const labelChanged = Boolean(label && label !== tab.label);
  if (labelChanged) tab.label = label;
  if (tab === state.activeBrowserTab) {
    updateBrowserAddress(url);
    updateBrowserHistoryButtons();
  }
  if (labelChanged) renderBrowserTabs();
}

async function loadBrowserTab(tab) {
  const view = tab.view;
  const native = view.tagName !== 'WEBVIEW';
  const request = {};
  tab.loading = request;
  try {
    let attached = native;
    try { attached ||= view.getWebContentsId() > 0; } catch { /* Wait for the guest to attach below. */ }
    if (!attached) {
      await new Promise((resolve, reject) => {
        const timeout = window.setTimeout(() => reject(new Error('标签页容器尚未准备完成')), 3000);
        view.addEventListener('dom-ready', () => { window.clearTimeout(timeout); resolve(); }, { once: true });
      });
    }
    if (!state.browserTabs.includes(tab) || !browserTabsAvailable() || !browserNavigationAllowed(tab.url)) return;
    await view.loadURL(tab.url, { examTab: true });
    if (!state.browserTabs.includes(tab) || tab.loading !== request) return;
    tab.loaded = true;
    if (!native || tab === state.activeBrowserTab) updateBrowserTabLocation(tab, targetBrowserUrl(view, tab.url));
  } catch (error) {
    if (state.browserTabs.includes(tab) && !/ERR_ABORTED|取消/.test(errorMessage(error))) showError(error, '标签页暂时无法打开');
  } finally { if (tab.loading === request) tab.loading = null; }
}

async function activateBrowserTab(tab) {
  if (!browserTabsAvailable() || !state.browserTabs.includes(tab) || tab === state.activeBrowserTab) return;
  state.activeBrowserTab = tab;
  const singleGuest = $('ojView').tagName !== 'WEBVIEW';
  if (!singleGuest) {
    $('ojView').classList.toggle('hidden', tab.view !== $('ojView'));
    for (const other of state.browserTabs) other.view.classList.toggle('hidden', other !== tab);
  }
  updateBrowserAddress(tab.url);
  renderBrowserTabs();
  if (singleGuest || !tab.loaded && !tab.loading) await loadBrowserTab(tab);
  if (state.activeBrowserTab === tab) {
    tab.view.focus();
    updateBrowserHistoryButtons();
  }
}

function browserTabsAvailable() {
  return isBrowserExam() && state.session?.status === 'IN_EXAM' && !state.session.lockdown
    && !state.loginResetting && !state.finishedScreenVisible && $('novaJudgeWaiting').classList.contains('hidden');
}

function openBrowserTab(url = contestWebsiteUrl(), foreground = true) {
  if (!browserTabsAvailable() || state.browserTabs.length >= 16 || !browserNavigationAllowed(url)) return;
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) return;
  const original = $('ojView');
  let view = original;
  if (original.tagName === 'WEBVIEW') {
    view = document.createElement('webview');
    for (const key of ['partition', 'allowpopups', 'webpreferences']) view.setAttribute(key, original.getAttribute(key) || '');
    view.setAttribute('src', 'about:blank');
    view.className = 'browser hidden';
    installWebviewGuards(view);
    original.after(view);
  }
  const label = parsed.href === contestWebsiteUrl() ? '比赛主页' : parsed.hostname;
  const tab = { view, url, label, loaded: false, history: [url], historyIndex: 0 };
  state.browserTabs.push(tab);
  if (foreground || !state.activeBrowserTab) void activateBrowserTab(tab);
  else {
    renderBrowserTabs();
    if (view.tagName === 'WEBVIEW') void loadBrowserTab(tab);
  }
}

function closeBrowserTab(tab = state.activeBrowserTab, fromPolicy = false) {
  if (!tab || (!fromPolicy && state.browserTabs.length <= 1)) return;
  const index = state.browserTabs.indexOf(tab);
  if (index < 0) return;
  state.browserTabs.splice(index, 1);
  if (!fromPolicy && browserNavigationAllowed(tab.url)) {
    state.closedBrowserTabs.push(tab.url);
    if (state.closedBrowserTabs.length > 16) state.closedBrowserTabs.shift();
  }
  if (tab.view !== $('ojView')) tab.view.remove();
  else if (tab.view.tagName === 'WEBVIEW' && tab.view.getURL?.() !== 'about:blank') {
    tab.view.classList.add('hidden');
    tab.view.src = 'about:blank';
  }
  if (tab === state.activeBrowserTab) {
    state.activeBrowserTab = null;
    const next = state.browserTabs[Math.min(index, state.browserTabs.length - 1)];
    if (next) void activateBrowserTab(next);
    else {
      state.contestPageLoaded = false;
      state.contestPageRetryAt = 0;
      if (!browserNavigationAllowed(contestWebsiteUrl())) {
        $('examBrowserLoginProgress').textContent = '管理员已拦截比赛主页。';
        showBrowserLogin('failed');
      }
    }
  }
  renderBrowserTabs();
}

function resetBrowserTabs() {
  for (const tab of state.browserTabs) if (tab.view !== $('ojView')) tab.view.remove();
  state.browserTabs = [];
  state.closedBrowserTabs = [];
  state.activeBrowserTab = null;
  renderBrowserTabs();
}

window.proctorApi.onExamBrowserAction?.(({ action, url, guestId }) => {
  if (!browserTabsAvailable()) return;
  if (action === 'open') openBrowserTab(url);
  else if (action === 'open-background') openBrowserTab(url, false);
  else if (action === 'page-location' || action === 'page-blocked') {
    const tab = state.browserTabs.find(item => {
      try { return item.view.getWebContentsId?.() === guestId; } catch { return false; }
    });
    if (tab && action === 'page-blocked') closeBrowserTab(tab, true);
    else if (tab) updateBrowserTabLocation(tab, url);
  }
  else if (action === 'new') openBrowserTab();
  else if (action === 'reopen' && state.browserTabs.length < 16) {
    while (state.closedBrowserTabs.length) {
      const address = state.closedBrowserTabs.pop();
      if (!browserNavigationAllowed(address)) continue;
      openBrowserTab(address);
      break;
    }
  }
  else if (action === 'duplicate') openBrowserTab(url || state.activeBrowserTab?.url);
  else if (action === 'close') closeBrowserTab();
  else if (action === 'back' || action === 'forward') navigateContestHistory(action);
  else if (action === 'select') {
    const tab = url === '9' ? state.browserTabs.at(-1) : state.browserTabs[Number(url) - 1];
    if (tab) void activateBrowserTab(tab);
  }
  else if (action === 'next-tab' || action === 'previous-tab') {
    const index = state.browserTabs.indexOf(state.activeBrowserTab);
    const count = state.browserTabs.length;
    if (count) void activateBrowserTab(state.browserTabs[(index + count + (action === 'next-tab' ? 1 : -1)) % count]);
  }
});

window.proctorApi.onRefreshShortcut(() => {
  if (state.session) {
    refreshContestPage();
    return;
  }
  if (state.loginStepReached) {
    void checkServerConnection().then(() => refreshPermissionCards()).catch(() => {});
    return;
  }
  void refreshPermissionStatus().catch((error) => showError(error, '页面刷新失败，请稍后重试'));
});

function contestParentUrl() {
  try {
    const url = new URL($('ojView').getURL());
    if (isNovaJudgeExam() && browserNavigationAllowed(url.href)
      && url.pathname === '/api/contests/' + state.exam.platformContestId + '/editorial') return contestWebsiteUrl() + '/editorial';
    if (isHydroBrowserExam()) {
      // Hydro problem and record pages live outside /contest/:id. Removing a
      // path segment would visit /p or an unscoped /record and trigger login
      // recovery after the main process rejects that navigation.
      const home = new URL(contestWebsiteUrl());
      const basePath = new URL(state.exam.platformBaseUrl).pathname.replace(/\/+$/, '');
      const contestId = state.exam.platformContestId;
      if (url.origin !== home.origin || url.searchParams.getAll('tid').some(id => id !== contestId)) return '';
      const path = basePath === '' || basePath === '/d/system'
        ? url.pathname.replace(/^\/d\/system(?=\/)/, '')
        : url.pathname.startsWith(basePath + '/') ? url.pathname.slice(basePath.length) : '';
      const route = path.replace(/\/+$/, '');
      const contest = `/contest/${contestId}`;
      const contestPage = route.startsWith(contest + '/') ? route.slice(contest.length + 1) : '';
      // Hydro can redirect /scoreboard straight back to its default XCPCIO view.
      const scoreboardEntry = /^scoreboard(?:\/(?:xcpcio|leagueboard|league-xcpcio))?$/.test(contestPage);
      const problem = /^\/p\/([\w.-]+)(\/(?:submit|file\/[^/]+))?$/.exec(route);
      if (problem && url.searchParams.get('tid') === contestId) {
        home.pathname = problem[2] ? `${basePath}/p/${problem[1]}` : `${basePath}${contest}/problems`;
        if (problem[2]) home.searchParams.set('tid', contestId);
      } else if (route === contest || scoreboardEntry || url.pathname.startsWith('/fs/') || /^\/record\/[a-f\d]{24}$/.test(route)
        || (route === '/record' && url.searchParams.get('tid') === contestId)
        || /^(?:print|clarification|file\/(?:public|private)\/[^/]+|domjudge-ui(?:\/(?:samples|booklet\.pdf))?)$/.test(contestPage)) {
        home.pathname += '/problems';
      } else if (/^scoreboard\/[\w-]+$/.test(contestPage) || /^domjudge-ui\/runs\/-?\d+\/[1-9]\d*$/.test(contestPage)) {
        home.pathname += '/scoreboard';
      } else return '';
      return home.toString();
    }
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = path.slice(0, path.lastIndexOf('/')) || '/';
    if (!browserNavigationAllowed(url.toString())) return '';
    return url.toString();
  } catch { return ''; }
}

function updateBrowserHistoryButtons() {
  const tab = state.activeBrowserTab;
  const view = tab?.view || $('ojView');
  try {
    $('browserBackBtn').disabled = tab
      ? !(view.tagName === 'WEBVIEW' ? view.canGoBack?.() : tab.historyIndex > 0)
      : !contestParentUrl();
    $('browserForwardBtn').disabled = tab && view.tagName !== 'WEBVIEW'
      ? tab.historyIndex >= tab.history.length - 1 : !view.canGoForward?.();
  } catch {
    $('browserBackBtn').disabled = true;
    $('browserForwardBtn').disabled = true;
  }
}

function navigateContestHistory(direction) {
  const tab = state.activeBrowserTab;
  const view = tab?.view || $('ojView');
  try {
    if (tab) {
      if (view.tagName === 'WEBVIEW') {
        if (direction === 'back' && view.canGoBack?.()) view.goBack();
        if (direction === 'forward' && view.canGoForward?.()) view.goForward();
      } else {
        const index = tab.historyIndex + (direction === 'back' ? -1 : 1);
        const url = tab.history[index];
        if (url && browserNavigationAllowed(url)) {
          tab.historyIndex = index;
          tab.url = url;
          void loadBrowserTab(tab);
        }
      }
      return;
    }
    if (direction === 'back') {
      const parent = contestParentUrl();
      if (parent) view.src = parent;
    }
    if (direction === 'forward' && view.canGoForward?.()) view.goForward();
  } finally {
    window.setTimeout(updateBrowserHistoryButtons, 0);
  }
}

function setContestZoom(nextFactor) {
  state.browserZoomFactor = Math.round(clamp(nextFactor, 0.5, 2) * 10) / 10;
  $('browserZoomPercent').textContent = `${Math.round(state.browserZoomFactor * 100)}%`;
  (state.activeBrowserTab?.view || $('ojView')).setZoomFactor?.(state.browserZoomFactor);
}

function updateBrowserAddress(url) {
  try {
    const visible = new URL(url);
    visible.search = '';
    visible.hash = '';
    $('browserUrl').textContent = visible.toString();
    $('browserUrl').title = visible.toString();
  } catch { /* Leave the last address visible when a navigation has failed. */ }
}

function installWebviewGuards(view = $('ojView')) {
  if (view.dataset.guardsInstalled === '1') return;
  view.dataset.guardsInstalled = '1';
  const block = (event) => {
    const url = event.url || event.newURL || '';
    if (browserNavigationAllowed(url)) return;
    if (isNovaJudgeExam()) {
      try {
        const target = new URL(url);
        if (target.origin === new URL(state.exam.platformBaseUrl).origin && (/^\/api\/problems\/[^/]+\/assets\/[^/]+$/.test(target.pathname)
          || [`/api/contests/${state.exam.platformContestId}/editorial`, `/api/contests/${state.exam.platformContestId}/rank-export`].includes(target.pathname)
          || /\.(?:pdf|zip|7z|rar|tar|gz|txt|csv|xlsx?|docx?|pptx?|cpp|c|h|py|java|in|out)$/i.test(target.pathname))) {
          event.preventDefault?.(); return;
        }
      } catch {}
    }
    event.preventDefault?.();
    if (isBrowserExam() && state.browserTabs.length) {
      void reportAlert('NETWORK_POLICY', 4, '内置浏览器尝试访问未授权页面', true);
      return;
    }
    state.contestPageLoaded = false;
    void reportAlert('NETWORK_POLICY', 4, `内置浏览器尝试访问非考试范围页面：${url}`, true);
    openContestHome();
  };
  const updateVisibleUrl = (event) => {
    if (event.isMainFrame === false) return;
    const tab = view.tagName === 'WEBVIEW' ? state.browserTabs.find(item => item.view === view) : state.activeBrowserTab;
    if (tab && (view.tagName === 'WEBVIEW' || !tab.loading)) updateBrowserTabLocation(tab, event.url);
    else if (!state.browserTabs.length) updateBrowserAddress(event.url);
    updateBrowserHistoryButtons();
  };
  view.addEventListener('will-navigate', block);
  view.addEventListener('will-frame-navigate', block);
  view.addEventListener('did-navigate', updateVisibleUrl);
  view.addEventListener('did-navigate-in-page', updateVisibleUrl);
  view.addEventListener('page-title-updated', event => {
    const tab = state.browserTabs.find(item => item.view === view);
    if (tab && event.title) updateBrowserTabLocation(tab, tab.url, event.title);
  });
  view.addEventListener('did-fail-load', (event) => {
    if (event.errorCode === -3 || event.isMainFrame === false) return;
    if (state.browserTabs.length) return;
    state.contestPageLoaded = false;
    // The loadURL promise owns the in-flight flag. Clearing it here can start
    // another remote login before that same failed navigation has settled.
    scheduleContestPageRetry();
    if (isBrowserExam() && !state.finishedScreenVisible) showBrowserLogin('failed');
  });
  view.addEventListener('dom-ready', () => {
    if (isBrowserExam() && state.session?.status === 'IN_EXAM') {
      void view.executeJavaScript("Boolean(document.querySelector('input[name=\"password\"]'))").then(needsLogin => {
        if (!needsLogin || state.contestPageLoading || new URL(targetBrowserUrl(view, contestWebsiteUrl())).origin !== new URL(contestWebsiteUrl()).origin) return;
        resetBrowserLogin();
        resetBrowserTabs();
        openContestHome();
      }).catch(() => {});
    }
    view.setZoomFactor?.(state.browserZoomFactor);
    updateBrowserHistoryButtons();
  });
}

function startClock() {
  clearInterval(state.clockTimer);
  const label = $('timeLabel'), time = $('timeValue');
  const timer = $('examStartTimer'), waiting = $('examStartWaitingMessage');
  const digits = ['examStartHours', 'examStartMinutes', 'examStartSeconds'].map($);
  const start = $('startBtn'), finish = $('finishBtn');
  const text = (element, value) => { if (element.textContent !== value) element.textContent = value; };
  let previousSeconds = null;
  const updateClock = () => {
    if (!state.contestPageLoading && !state.contestPageLoaded &&
        performance.now() >= state.contestPageRetryAt && contestWebsiteUrl()) openContestHome();
    const now = examServerNow();
    const startAt = new Date(state.exam.startAt).getTime();
    const activeStatus = ['IN_EXAM', 'LOCKED', 'FINISHED'].includes(state.session.status);
    if (!state.session.startedAt && !activeStatus) {
      text(label, '考试总时长');
      text(time, formatDuration(Number(state.exam.durationMinutes || 0) * 60_000));
      time.parentElement?.classList.remove('urgent');
      if (isBrowserExam()) {
        const remaining = Math.max(0, Math.ceil((startAt - now) / 1000));
        timer.classList.toggle('hidden', !(remaining > 0));
        waiting.classList.toggle('hidden', remaining > 0);
        if (remaining > 0 && remaining !== previousSeconds) {
          const values = [Math.floor(remaining / 3600), Math.floor(remaining % 3600 / 60), remaining % 60];
          digits.forEach((digit, index) => text(digit, String(values[index]).padStart(2, '0')));
          previousSeconds = remaining;
        } else if (remaining === 0) {
          text(waiting, now >= Date.parse(state.exam.endAt) ? '考试已结束'
            : state.browserLogin?.target ? '已到开考时间，请确认开始考试' : '已到开考时间，正在等待答题平台登录');
        }
        const disabled = !canStartBrowserExam(now);
        if (start.disabled !== disabled) start.disabled = disabled;
        start.classList.remove('hidden'); finish.classList.add('hidden');
        if (disabled) closeStartConfirmation();
        else openStartConfirmation(true);
        return;
      }
      // 开始考试由内置考试网页的概览页统一处理，避免出现两套入口。
      start.classList.add('hidden');
      finish.classList.add('hidden');
      return;
    }
    const started = state.session.startedAt ? new Date(state.session.startedAt).getTime() : startAt;
    const serverEnd = state.session.effectiveEndAt ? new Date(state.session.effectiveEndAt).getTime() : Number.NaN;
    const end = Number.isFinite(serverEnd)
      ? serverEnd
      : ['ACM', 'XCPC'].includes(state.exam.contestRule) || !state.exam.flexible
        ? new Date(state.exam.endAt).getTime()
        : Math.min(started + state.exam.durationMinutes * 60000, new Date(state.exam.endAt).getTime());
    const finished = state.session.status === 'FINISHED' || now >= end;
    const remaining = Math.max(0, end - now);
    closeStartConfirmation();
    text(label, finished ? '考试已结束' : '考试剩余时间');
    text(time, finished ? '00:00:00' : formatDuration(remaining));
    time.parentElement?.classList.toggle('urgent', !finished && remaining <= 10 * 60_000);
    start.classList.add('hidden');
    finish.classList.toggle('hidden', finished);
    // Only the authenticated server session may end monitoring.
    if (state.session.status === 'FINISHED') {
      void showFinishedScreen('本场考试已结束，无法再次进入。').catch((error) => {
        state.finishedScreenVisible = false;
        showError(error);
      });
    }
  };
  updateClock();
  state.clockTimer = window.setInterval(updateClock, 500);
}

function canStartBrowserExam(now = examServerNow()) {
  return isBrowserExam() && state.session?.status === 'APPROVED' && !state.session.startedAt &&
    Boolean(state.browserLogin?.target) &&
    !state.session.lockdown && !state.sessionRevoked && !state.finishedScreenVisible && !state.startingExamSession &&
    now >= Date.parse(state.exam.startAt) && now < Date.parse(state.exam.endAt);
}

function canShowStartConfirmation() {
  return !$('examPanel').classList.contains('hidden') && !$('app').inert &&
    $('examNoticeModal').classList.contains('hidden') && $('networkWarningModal').classList.contains('hidden');
}

function openStartConfirmation(automatic = false) {
  const dialog = $('startConfirmModal');
  if (dialog.open || !canStartBrowserExam() || !canShowStartConfirmation()) return;
  const key = JSON.stringify([state.serverUrl, state.session.id, state.exam.startAt]);
  if (automatic && (state.startPromptKey === key || document.visibilityState === 'hidden')) return;
  dialog.showModal();
  state.startPromptKey = key;
}

function closeStartConfirmation() {
  const dialog = $('startConfirmModal');
  if (dialog.open) dialog.close();
}

async function startExam() {
  if (!$('startConfirmModal').open || !canStartBrowserExam() || !canShowStartConfirmation()) return;
  const sessionId = state.session.id;
  state.startingExamSession = sessionId;
  closeStartConfirmation();
  try {
    const session = await api('/api/client/session/start', {
      method: 'POST',
      body: JSON.stringify({ sessionId, confirm: true })
    });
    if (state.session?.id !== sessionId || !acceptSessionSnapshot(session) ||
        state.session?.status === 'FINISHED' || state.finishedScreenVisible) return;
    $('examStartWaitingMessage').textContent = '监考已开始，正在连接答题平台。';
    openContestHome();
    $('ojView').focus();
  } finally {
    if (state.startingExamSession === sessionId) state.startingExamSession = null;
  }
}

async function finishExam() {
  const expected = `考号${state.candidate.examNumber}，姓名${state.candidate.name || state.candidate.teamName || state.candidate.examNumber}确认结束考试`;
  $('finishConfirmExpected').textContent = expected;
  $('finishConfirmInput').value = '';
  $('finishConfirmSubmit').disabled = true;
  $('finishConfirmModal').classList.remove('hidden');
  window.setTimeout(() => $('finishConfirmInput').focus(), 0);
}

async function confirmFinishExam() {
  const expected = $('finishConfirmExpected').textContent;
  const input = $('finishConfirmInput').value.trim();
  if (input !== expected) return;
  $('finishConfirmSubmit').disabled = true;
  const session = await api('/api/client/session/finish', {
    method: 'POST',
    body: JSON.stringify({ sessionId: state.session.id, confirmationText: input })
  });
  acceptSessionSnapshot(session);
  await showFinishedScreen('你已确认结束本场考试，无法再次进入。');
}

async function finishCheatingExam() {
  await finishExam();
}

async function appealCheating() {
  if (!window.proctorWindowPolicy(state.session).cheating) throw new Error('当前没有需要申诉的作弊标记');
  $('appealError').textContent = '';
  $('appealModal').classList.remove('hidden');
  $('appealMessage').focus();
}

async function submitCheatingAppeal() {
  const message = $('appealMessage').value.trim();
  if (!message) { $('appealError').textContent = '请填写申诉内容'; return; }
  if (!state.session || !window.proctorWindowPolicy(state.session).cheating) {
    $('appealError').textContent = '考试状态已变化，请关闭窗口后重新检查'; return;
  }
  if ($('appealSubmit').disabled) return;
  const sessionId = state.session.id;
  $('appealSubmit').disabled = true;
  $('appealError').textContent = '';
  try {
    await api('/api/client/cheating/appeal', { method: 'POST', body: JSON.stringify({ sessionId, message }) });
    if (state.session?.id !== sessionId) return;
    $('appealMessage').value = '';
    $('appealModal').classList.add('hidden');
    showToast('申诉已提交，请等待监考老师处理');
  } catch (error) {
    $('appealError').textContent = window.proctorUserMessage(error, '申诉未提交成功，请稍后重试或联系监考老师');
  } finally { $('appealSubmit').disabled = false; }
}

async function startHeartbeat(generation = state.monitoringGeneration) {
  const sessionId = state.session?.id;
  if (!sessionId) return;
  window.proctorDesktopVoice?.start?.();
  clearInterval(state.heartbeatTimer);
  clearInterval(state.mediaStateTimer);
  clearInterval(state.liveFrameTimer);
  clearInterval(state.reconnectTimer);
  state.reconnectTimer = 0;
  state.heartbeatRetryAt = 0;
  await window.proctorApi.setWindowMode(window.proctorWindowPolicy(state.session).mode);
  if (generation !== state.monitoringGeneration || state.finishedScreenVisible) return;
  startExamConnectionDisplay();
  state.heartbeatTimer = window.setInterval(() => void heartbeatTick(), 5000);
  ensureUploadFlushTimer();
  state.mediaStateTimer = window.setInterval(() => void refreshMediaState().catch(error => console.warn('[media-state]', errorMessage(error))), 8000);
  state.liveFrameTimer = 0;
  // Component recovery is independent of the authenticated connection. A
  // damaged/slow capture driver must not prevent the first heartbeat forever.
  void permissionProbe('网络检测恢复', async () => {
    await window.proctorApi.resetNetworkDomainObservations();
    if (generation !== state.monitoringGeneration || state.finishedScreenVisible) return;
    return window.proctorApi.startNetworkDomainMonitor();
  }, 30_000).catch(error => console.warn('[network-monitor-start]', errorMessage(error)));
  void permissionProbe('USB 检测启动', () => {
    if (generation === state.monitoringGeneration && !state.finishedScreenVisible) {
      return window.proctorApi.watchUsbEvents?.(sessionId, state.session?.peripheralsBaselineFingerprint || state.baselineFingerprint);
    }
  })
    .catch(error => console.warn('[usb-events]', errorMessage(error)));
  await heartbeatTick();
  void refreshMediaState().catch(error => console.warn('[media-state]', errorMessage(error)));
}

function refreshMediaState() {
  const context = {
    sessionId: state.session?.id,
    generation: state.monitoringGeneration,
    serverUrl: state.serverUrl,
    sessionToken: state.sessionToken
  };
  if (!context.sessionId || !mobileReconnectContextIsCurrent(context)) {
    updateLocalPreviews();
    return Promise.resolve();
  }
  if (state.mediaStateRequest && mobileReconnectContextIsCurrent(state.mediaStateRequest.context)) return state.mediaStateRequest.promise;
  const request = { context, promise: null };
  state.mediaStateRequest = request;
  request.promise = readMediaState(context).finally(() => { if (state.mediaStateRequest === request) state.mediaStateRequest = null; });
  return request.promise;
}

async function readMediaState(context) {
  const requestId = ++state.mediaStateRequestId;
  if (state.requirements?.isPublicTest) {
    const result = await api(`/api/client/test-environment?sessionId=${encodeURIComponent(context.sessionId)}`).catch(() => null);
    if (!mobileReconnectContextIsCurrent(context)) return;
    const labels = { DESKTOP_SCREEN: '屏幕', DESKTOP_CAMERA: '前置', MOBILE_CAMERA: '第二机位' };
    $('testStreamStatus').textContent = result ? result.channels.filter(item => item.channel !== 'MOBILE_CAMERA' || state.requirements?.requireSecondCamera).map(item => `${labels[item.channel]}：${item.ready ? '推流通过' : item.channel === 'DESKTOP_CAMERA' ? '未推流，不影响开考' : item.available ? '等待推流' : '检测暂不可用'}`).join(' · ') : '推流检测暂不可用';
  }
  updateLocalPreviews();
  // The second device continues uploading its own audit stream, but the
  // desktop client deliberately never pulls or renders the MOBILE_CAMERA HLS
  // channel. Only the local screen and computer camera are shown here.
  const recoveryPairCode = state.mobileReconnectPairCode;
  const query = new URLSearchParams({ sessionId: context.sessionId, summaryOnly: 'true' });
  if (recoveryPairCode) query.set('recoveryPairCode', recoveryPairCode);
  const result = await api(`/api/client/media-state?${query}`);
  if (requestId !== state.mediaStateRequestId || !mobileReconnectContextIsCurrent(context)) return;
  const mobileLastSeenAt = result.session?.lastMiniProgramSeenAt ? new Date(result.session.lastMiniProgramSeenAt).getTime() : 0;
  const requireSecondCamera = Boolean(result.session?.requireSecondCamera);
  const mobileOffline = requireSecondCamera && (Boolean(result.session?.miniProgramOfflineAt) || !mobileLastSeenAt || examServerNow() - mobileLastSeenAt > 15_000);
  $('mobileReconnectQr').classList.toggle('hidden', !requireSecondCamera);
  $('mobileReconnectQr').classList.toggle('offline', mobileOffline);
  $('mobileReconnectQrTitle').textContent = mobileOffline ? '第二机位已断联' : '第二机位重连';
  if (requireSecondCamera) {
    // A recovery code is one-use. Replace it as soon as a scan consumes it,
    // including repeated disconnect tests on the same phone and session.
    if (recoveryPairCode && recoveryPairCode === state.mobileReconnectPairCode &&
      (!result.recoveryPair || result.recoveryPair.claimedAt)) resetMobileReconnectQr(false);
    void ensureMobileReconnectQr();
  } else resetMobileReconnectQr();
}

function mobileReconnectContextIsCurrent(context) {
  return context.sessionId === state.session?.id
    && context.generation === state.monitoringGeneration
    && context.serverUrl === state.serverUrl
    && context.sessionToken === state.sessionToken
    && !state.loginResetting && !state.finishedScreenVisible && state.session?.status !== 'FINISHED';
}

function resetMobileReconnectQr(hide = true) {
  state.mobileReconnectQrContext = null;
  state.mobileReconnectQrGenerating = false;
  state.mobileReconnectPairCode = '';
  state.mobileReconnectPairExpiresAt = 0;
  $('mobileReconnectQrImage').removeAttribute('src');
  $('mobileReconnectQrCode').textContent = '------';
  $('mobileReconnectQrStatus').textContent = '正在生成重连二维码';
  if (hide) {
    $('mobileReconnectQr').classList.add('hidden');
    $('mobileReconnectQr').classList.remove('offline');
    $('mobileReconnectQrTitle').textContent = '第二机位重连';
  }
}

async function ensureMobileReconnectQr(force = false) {
  if (!state.session?.id || !state.desktopInfo || state.finishedScreenVisible || state.session.status === 'FINISHED') return;
  if (!state.mobileReconnectQrContext || !mobileReconnectContextIsCurrent(state.mobileReconnectQrContext)) {
    resetMobileReconnectQr(false);
    state.mobileReconnectQrContext = {
      sessionId: state.session.id,
      generation: state.monitoringGeneration,
      serverUrl: state.serverUrl,
      sessionToken: state.sessionToken
    };
  }
  const context = state.mobileReconnectQrContext;
  const isCurrent = () => context === state.mobileReconnectQrContext && mobileReconnectContextIsCurrent(context);
  if (state.mobileReconnectQrGenerating) return;
  if (!force && state.mobileReconnectPairCode && state.mobileReconnectPairExpiresAt > performance.now() + 30_000) return;
  if (state.mobileReconnectPairExpiresAt <= performance.now()) {
    $('mobileReconnectQrImage').removeAttribute('src');
    $('mobileReconnectQrCode').textContent = '------';
    state.mobileReconnectPairCode = '';
  }
  state.mobileReconnectQrGenerating = true;
  $('mobileReconnectQrStatus').textContent = '正在生成重连二维码';
  const requestedAt = performance.now();
  try {
    const pair = await api('/api/client/pair', {
      method: 'POST',
      body: JSON.stringify({
        ...state.desktopInfo,
        sessionId: context.sessionId,
        screenOk: screenCaptureLive() || screenSourceUsable(),
        desktopCameraOk: cameraCaptureLive(),
        peripheralsFingerprint: state.baselineFingerprint
      })
    });
    if (!isCurrent()) return;
    // A relative server lifetime is independent of the computer's wall clock.
    // Subtract the complete request time conservatively before caching the QR.
    const serverNow = new Date(pair.serverNow).getTime();
    const lifetime = Number.isFinite(serverNow)
      ? new Date(pair.expiresAt).getTime() - serverNow
      : new Date(pair.expiresAt).getTime() - Date.now();
    const receivedAt = performance.now();
    const expiresAt = receivedAt + Math.max(0, lifetime - (receivedAt - requestedAt));
    const mobileOrigin = mobileWebsiteOrigin();
    if (!mobileOrigin) throw new Error('未配置手机第二机位页面地址');
    const url = new URL(mobileWebsiteUrl());
    url.searchParams.set('apiBase', mobileApiBase());
    url.searchParams.set('pairCode', pair.pairCode);
    url.searchParams.set('reconnect', '1');
    if (!pair.recoverySecret) throw new Error('服务器缺少安全恢复凭证，请更新监考后台');
    url.hash = 'recoverySecret=' + encodeURIComponent(pair.recoverySecret);
    const dataUrl = await window.proctorApi.createQrDataUrl(url.toString());
    if (!isCurrent()) return;
    // Decode off the visible image so a late response cannot replace another
    // session's displayed QR while its image decoding is still in progress.
    const image = new Image();
    image.src = dataUrl;
    if (typeof image.decode === 'function') await image.decode();
    if (!isCurrent()) return;
    if (!Number.isFinite(expiresAt) || expiresAt <= performance.now()) throw new Error('重连二维码已过期，请稍后重试');
    $('mobileReconnectQrImage').src = dataUrl;
    state.mobileReconnectPairCode = pair.pairCode;
    state.mobileReconnectPairExpiresAt = expiresAt;
    $('mobileReconnectQrCode').textContent = pair.pairCode;
    $('mobileReconnectQrStatus').textContent = '手机扫码后将直接恢复第二机位';
  } catch (error) {
    if (!isCurrent()) return;
    if (state.mobileReconnectPairExpiresAt <= performance.now()) {
      $('mobileReconnectQrImage').removeAttribute('src');
      $('mobileReconnectQrCode').textContent = '------';
      state.mobileReconnectPairCode = '';
    }
    $('mobileReconnectQrStatus').textContent = '二维码暂不可用';
    showError(error, '重连二维码生成失败，请稍后重试');
  } finally {
    if (context === state.mobileReconnectQrContext) state.mobileReconnectQrGenerating = false;
  }
}

function offlineDurationText() {
  if (!state.networkOfflineSince) return '';
  return formatDuration(Date.now() - state.networkOfflineSince);
}

function renderExamConnectionStatus(connection) {
  const badge = $('examConnectionStatus');
  badge.classList.toggle('hidden', !connection.active);
  badge.classList.toggle('connected', connection.phase === 'connected');
  badge.classList.toggle('offline', connection.phase === 'offline');
  setPreviewStatus('examConnectionText', connection.phase === 'connected' ? '监考连接正常' : connection.phase === 'offline' ? `连接已断开 · ${connection.offlineSeconds} 秒 · 自动重连中` : '连接检测中…');
  const modal = $('networkWarningModal');
  const wasVisible = !modal.classList.contains('hidden');
  modal.classList.toggle('hidden', !connection.warning);
  setPreviewStatus('networkWarningDuration', `已断开 ${connection.offlineSeconds} 秒`);
  $('networkReconnectNow').disabled = state.heartbeatBusy;
  if (connection.warning && !wasVisible) {
    closeStartConfirmation();
    $('networkReconnectNow').focus();
  }
  if (connection.active && connection.phase === 'offline') startReconnectLoop();
}

const examConnection = window.createExamConnectionMonitor({ changed: renderExamConnectionStatus });
function startExamConnectionDisplay() {
  if (state.connectionStatusTimer) return;
  examConnection.start();
  state.connectionStatusTimer = window.setInterval(() => examConnection.tick(), 1000);
}
function stopExamConnectionDisplay() {
  clearInterval(state.connectionStatusTimer); state.connectionStatusTimer = 0;
  examConnection.stop();
}

function setOfflineStatus(error) {
  examConnection.disconnected();
  if (!state.networkOfflineSince) state.networkOfflineSince = Date.now();
  const queuedText = '录屏片段正在本地保存，恢复连接后会自动补传';
  $('examStatus').textContent = `网络连接异常，已断开 ${offlineDurationText()}，正在第 ${state.reconnectAttempts + 1} 次重连；${queuedText}。`;
}

function stopReconnectLoop() {
  clearInterval(state.reconnectTimer);
  state.reconnectTimer = 0;
  state.reconnectAttempts = 0;
  state.networkOfflineSince = 0;
  state.heartbeatRetryAt = 0;
}

function startReconnectLoop() {
  if (state.reconnectTimer || !state.session || state.session.status === 'FINISHED') return;
  state.reconnectTimer = window.setInterval(() => void heartbeatTick(), 2000);
}

function recoverStoppedCaptures() {
  if (state.monitoringStarting) return;
  void window.proctorDesktopMicrophone?.acquire?.();
  if (!screenCaptureLive() && !state.captureRecoveryBusy && !state.captureRecoveryTimer
    && performance.now() >= state.screenCaptureRetryAt) {
    state.captureRecoveryRetries = 0;
    scheduleWindowModeCaptureRecovery();
  }
  if (state.requirements?.requireFrontCamera && !cameraCaptureLive()
    && state.capturePending.camera?.generation !== state.monitoringGeneration) {
    void startOptionalCameraCapture();
  }
}

async function heartbeatTick() {
  if (state.loginResetting || state.testDisconnecting || state.heartbeatBusy || !state.session || state.session.status === 'FINISHED' || state.finishedScreenVisible) return;
  // Local capture and evidence must recover even while every network request
  // is failing or waiting for its retry deadline.
  recoverStoppedCaptures();
  if (performance.now() < state.heartbeatRetryAt) return;
  state.heartbeatBusy = true;
  const generation = state.monitoringGeneration;
  try {
    await sendHeartbeat();
    if (generation !== state.monitoringGeneration || state.finishedScreenVisible) return;
    state.heartbeatRetryAt = 0;
    void flushPendingAlerts();
    if (state.reconnectTimer || state.networkOfflineSince) {
      stopReconnectLoop();
      warnCandidate('网络已恢复，正在补传断网期间录屏。');
      $('examStatus').textContent = state.session.startedAt ? '网络已恢复，考试继续进行中' : '网络已恢复，等待确认开始考试';
    }
    void flushUploadQueue();
  } catch (error) {
    if (generation !== state.monitoringGeneration || state.finishedScreenVisible) return;
    state.reconnectAttempts += 1;
    const delay = Math.min(15_000, 1000 * 2 ** Math.min(state.reconnectAttempts - 1, 4));
    state.heartbeatRetryAt = performance.now() + delay * (0.75 + Math.random() * 0.5);
    if (!state.networkOfflineSince) void reportAlert('CLIENT_OFFLINE', 4, '客户端网络连接中断', true);
    setOfflineStatus(error);
    startReconnectLoop();
  } finally {
    state.heartbeatBusy = false;
  }
}

function normalizedSecurityList(value) {
  // Missing/failed scans are unknown, never a successful recovery observation.
  return Array.isArray(value) ? [...new Set(value)].sort() : undefined;
}

function observeLocalCondition(observed, key, active, severity, now) {
  const entry = observed[key] ||= { active: false, severity: 0 };
  if (active === undefined || active) {
    delete entry.healthySince;
    delete entry.lastHealthyAt;
    if (active === undefined) return false;
    const report = !entry.active || severity > entry.severity;
    entry.active = true;
    entry.severity = Math.max(entry.severity, severity);
    return report;
  }
  if (!entry.active) return false;
  // One empty process/DNS sample is commonly enumeration jitter. Heartbeats
  // retain every current observation, while local offline evidence only opens
  // a new episode after a sustained sequence of healthy scans.
  if (entry.lastHealthyAt === undefined || now < entry.lastHealthyAt || now - entry.lastHealthyAt > 15_000) entry.healthySince = now;
  entry.lastHealthyAt = now;
  if (now - entry.healthySince >= 30_000) {
    entry.active = false;
    entry.severity = 0;
    delete entry.healthySince;
    delete entry.lastHealthyAt;
  }
  return false;
}

function observeSecuritySnapshot(snapshot, context) {
  const scope = `${context.serverUrl}:${context.sessionId}:${context.generation}`;
  if (state.securityAlertObservation?.scope !== scope) state.securityAlertObservation = { scope };
  const observed = state.securityAlertObservation;
  const now = performance.now();
  for (const [field, type, prefix] of [
    ['disallowedProcesses', 'PROCESS_POLICY', '发现不允许的进程：'],
    ['networkRemotes', 'NETWORK_POLICY', '发现外部域名活动（来源见括号）：']
  ]) {
    const values = normalizedSecurityList(snapshot[field]);
    const active = values ? values.length > 0 : undefined;
    if (observeLocalCondition(observed, field, active, 4, now)) {
      // Keep the durable offline alert/evidence path, but only on an actual
      // scan transition. Heartbeats carry the complete current set and the
      // server merges both paths into the same ongoing incident.
      void reportAlert(type, 4, `${prefix}${values.join('、')}`, true, { transition: true }).catch(() => {});
    }
  }
  const status = snapshot.networkDomainStatus;
  const abnormal = status ? ['unavailable', 'idle'].includes(status.state) : undefined;
  const severity = status?.state === 'unavailable' ? 4 : 2;
  if (observeLocalCondition(observed, 'networkMonitor', abnormal, severity, now)) {
    void reportAlert('NETWORK_POLICY', severity,
      `整机域名检测状态：${status.message}`, false, { key: 'network-monitor', transition: true }).catch(() => {});
  }
}

function refreshReactionClock() {
  const { id: sessionId } = state.session;
  const { monitoringGeneration, serverUrl, sessionToken } = state;
  const scope = `${serverUrl}:${sessionId}:${monitoringGeneration}`;
  if (state.reactionClockRequest?.scope === scope && state.reactionClockRequest.sessionToken === sessionToken
    || state.reactionClock?.scope === scope && performance.now() - state.reactionClock.checkedAt < 30_000) return;
  const request = { scope, sessionToken };
  state.reactionClockRequest = request;
  const sent = Date.now();
  const startedAt = performance.now();
  void api('/api/client/time').then(clock => {
    if (state.reactionClockRequest !== request || state.monitoringGeneration !== monitoringGeneration ||
      state.serverUrl !== serverUrl || state.sessionToken !== sessionToken || state.session?.id !== sessionId ||
      state.finishedScreenVisible || !state.requirements?.reactionEnabled) return;
    const checkedAt = performance.now();
    const elapsed = checkedAt - startedAt;
    const clockOffsetMs = clock.serverTime - (sent + elapsed / 2);
    if (Number.isFinite(clockOffsetMs) && elapsed < 2000 && Math.abs(Date.now() - sent - elapsed) < 100) {
      state.reactionClock = { scope, checkedAt, clockOffsetMs, clockUncertaintyMs: elapsed / 2 };
    }
  }).catch(() => { /* Recording marks missing offsets explicitly. */ })
    .finally(() => { if (state.reactionClockRequest === request) state.reactionClockRequest = null; });
}

function heartbeatBody(payload, events) {
  if (!events?.length) return JSON.stringify(payload);
  // Retain any unsent events in the native queue for the next heartbeat.
  const encoder = new TextEncoder();
  const base = JSON.stringify(payload);
  let remaining = 64 * 1024 - encoder.encode(base).byteLength - 32;
  const batch = [];
  for (const event of events.slice(0, 64)) {
    remaining -= encoder.encode(JSON.stringify(event)).byteLength + 1;
    if (remaining < 0) break;
    batch.push(event);
  }
  if (batch.length) payload.system.peripheralEvents = batch;
  return batch.length ? JSON.stringify(payload) : base;
}

async function sendHeartbeat() {
  if (!state.session) return;
  const generation = state.monitoringGeneration;
  const sessionId = state.session.id;
  const hosts = currentServerHosts();
  const observedAt = performance.now();
  // OS scans can be slow on Windows. Refresh them independently so they do
  // not hold up the online heartbeat or revoke a connected candidate.
  const scanScope = `${state.serverUrl}:${sessionId}:${generation}`;
  const peripheralUnlockNonce = state.session.unlockNonce ?? null;
  const peripheralScope = peripheralUnlockNonce ? `${scanScope}:${peripheralUnlockNonce}` : scanScope;
  if (window.proctorApi.readUsbEvents && !state.usbEventRequest) {
    const request = { scope: scanScope };
    const startedAt = globalThis.performance?.now();
    const unlock = state.peripheralUnlockObserved;
    state.usbEventRequest = request;
    void window.proctorApi.readUsbEvents(sessionId).then(result => {
      if (state.usbEventRequest !== request) return;
      const events = result?.events?.map(({ observedAgeMs, ...event }) => {
        if (!Number.isSafeInteger(observedAgeMs) || observedAgeMs < 0) return event;
        // Use the start of the IPC read as a lower bound. The time spent in
        // transit must not turn a pre-unlock device change into a new one.
        const afterUnlock = unlock?.sessionId === sessionId && unlock.nonce === peripheralUnlockNonce &&
          startedAt - observedAgeMs > unlock.at;
        return { ...event, unlockNonce: afterUnlock ? unlock.nonce : null };
      });
      state.usbEventSnapshot = { scope: scanScope, events };
    }).catch(error => console.warn('[heartbeat-usb-events]', errorMessage(error)))
      .finally(() => { if (state.usbEventRequest === request) state.usbEventRequest = null; });
  }
  // USB observations have their own IPC and freshness. A slow process
  // signature check must never delay a successful device observation.
  const peripheralSchedule = state.peripheralSnapshotSchedule;
  if (!state.peripheralSnapshotRequest && (!peripheralSchedule || peripheralSchedule.scope !== peripheralScope || observedAt - peripheralSchedule.startedAt >= 5000)) {
    const context = { generation, sessionId, serverUrl: state.serverUrl };
    const isCurrent = () => context.generation === state.monitoringGeneration && context.sessionId === state.session?.id &&
      context.serverUrl === state.serverUrl && (state.session.unlockNonce ?? null) === peripheralUnlockNonce;
    state.peripheralSnapshotRequest = context;
    state.peripheralSnapshotSchedule = { scope: peripheralScope, startedAt: observedAt };
    void window.proctorApi.getPeripheralSnapshot().then(snapshot => {
      if (state.peripheralSnapshotRequest === context && isCurrent()) {
        state.peripheralSnapshot = { ...snapshot, scope: peripheralScope, observedAt: performance.now() };
      }
    }).catch(error => {
      if (state.peripheralSnapshotRequest === context && isCurrent()) {
        state.peripheralSnapshot = { peripheralScanOk: false, scope: peripheralScope, observedAt: performance.now() };
      }
      console.warn('[heartbeat-peripherals]', errorMessage(error));
    }).finally(() => { if (state.peripheralSnapshotRequest === context) state.peripheralSnapshotRequest = null; });
  }
  const scanSchedule = state.heartbeatSnapshotSchedule;
  // Keep the normal five-second scan cadence during the faster two-second
  // reconnect loop, without delaying heartbeat delivery or USB observations.
  if (!state.heartbeatSnapshotRequest && (!scanSchedule || scanSchedule.scope !== scanScope || observedAt - scanSchedule.startedAt >= 5000)) {
    const context = { generation, sessionId, serverUrl: state.serverUrl };
    state.heartbeatSnapshotRequest = context;
    state.heartbeatSnapshotSchedule = { scope: scanScope, startedAt: observedAt };
    void window.proctorApi.getSecuritySnapshot(hosts, false).then(snapshot => {
      if (context.generation === state.monitoringGeneration && context.sessionId === state.session?.id && context.serverUrl === state.serverUrl) {
        state.heartbeatSnapshot = snapshot;
        state.heartbeatSnapshotFreshness = { scope: scanScope, observedAt: performance.now() };
        observeSecuritySnapshot(snapshot, context);
      }
    }).catch(error => {
      if (context.generation === state.monitoringGeneration && context.sessionId === state.session?.id && context.serverUrl === state.serverUrl) {
        state.heartbeatSnapshotFreshness = null;
        observeSecuritySnapshot({}, context);
      }
      console.warn('[heartbeat-security]', errorMessage(error));
    })
      .finally(() => { if (state.heartbeatSnapshotRequest === context) state.heartbeatSnapshotRequest = null; });
  }
  const snapshot = state.heartbeatSnapshot || {};
  // A single cached healthy result must expire before the server's ten-second
  // recovery window. Allow normal five-second scans some scheduling tolerance,
  // but treat failures or a stalled scan as unknown instead of repeating []
  // forever. USB uses its independent observation and the same expiry bound.
  const snapshotFreshness = state.heartbeatSnapshotFreshness;
  const snapshotFresh = snapshotFreshness?.scope === scanScope && observedAt - snapshotFreshness.observedAt < 7500;
  const peripheral = state.peripheralSnapshot?.scope === peripheralScope ? state.peripheralSnapshot : null;
  const peripheralFresh = peripheral && observedAt - peripheral.observedAt < 7500;
  // A slow heartbeat response can skip one polling tick. When the next tick
  // starts a fresh probe, an expired prior success is unknown until that probe
  // completes, rather than evidence of probe failure. Never extend this grace
  // to an explicit failure, and never send the stale fingerprint during it.
  const awaitingPeripheral = (!peripheral || !peripheralFresh && peripheral.peripheralScanOk === true && peripheral.peripheralsFingerprint)
    && state.peripheralSnapshotRequest
    && state.peripheralSnapshotSchedule?.scope === peripheralScope && observedAt - state.peripheralSnapshotSchedule.startedAt < 7500;
  const peripheralScanOk = awaitingPeripheral ? undefined
    : Boolean(peripheralFresh && peripheral.peripheralScanOk === true && peripheral.peripheralsFingerprint);
  if (generation !== state.monitoringGeneration || state.session?.id !== sessionId || state.finishedScreenVisible) return;
  const screenCaptureOk = !!state.screenStream?.getVideoTracks().some((track) => track.readyState === 'live');
  const cameraCaptureOk = !!state.cameraStream?.getVideoTracks().some((track) => track.readyState === 'live');
  // 心跳不仅检查本地轨道，还检查对应 RTMP 管道是否已启动，避免“本地有预览但后台无流”仍显示正常。
  const screenOk = screenCaptureOk && (state.whipStartingChannels.has('DESKTOP_SCREEN') || state.rtmpStreamingChannels.has('DESKTOP_SCREEN'));
  const desktopCameraOk = cameraCaptureOk && (state.whipStartingChannels.has('DESKTOP_CAMERA') || state.rtmpStreamingChannels.has('DESKTOP_CAMERA'));
  // The authenticated heartbeat owns peripheral decisions and recording events.
  // A separate direct alert can race a fingerprint-format migration or a proctor
  // unlock and incorrectly lock the session after the server accepted its state.

  const telemetry = values => snapshotFresh ? normalizedSecurityList(values)?.slice(0, 16).map(value => String(value).slice(0, 128)) : undefined;
  const payload = {
    sessionId,
    deviceId: state.desktopInfo.deviceId,
    side: 'DESKTOP',
    capture: state.monitoringStarting ? undefined : { screenOk, desktopCameraOk },
    system: {
      processes: telemetry(snapshot.disallowedProcesses),
      networkRemotes: telemetry(snapshot.networkRemotes),
      peripheralsFingerprint: peripheralScanOk ? peripheral.peripheralsFingerprint : undefined,
      peripheralScanOk,
      peripheralUnlockNonce,
      vmSignals: telemetry(snapshot.vmSignals),
      activeWindow: snapshotFresh && typeof snapshot.activeWindow === 'string' ? snapshot.activeWindow.slice(0, 512) : undefined
    }
  };
  const usbEvents = state.usbEventSnapshot?.scope === scanScope ? state.usbEventSnapshot.events : undefined;
  const result = await api('/api/client/heartbeat', { method: 'POST', body: heartbeatBody(payload, usbEvents) });
  if (generation !== state.monitoringGeneration || state.session?.id !== sessionId || state.finishedScreenVisible) return;
  if (result.acceptedPeripheralEventIds?.length) {
    const acknowledged = new Set(result.acceptedPeripheralEventIds);
    if (usbEvents?.some(event => acknowledged.has(event.id) && event.inventoryFingerprint &&
        event.unlockNonce === peripheralUnlockNonce)) {
      state.peripheralSnapshot = null;
      state.peripheralSnapshotSchedule = null;
      state.peripheralSnapshotRequest = null;
    }
    const cache = state.usbEventSnapshot;
    if (cache?.scope === scanScope && cache.events) cache.events = cache.events.filter(event => !acknowledged.has(event.id));
    void window.proctorApi.acknowledgeUsbEvents?.(sessionId, result.acceptedPeripheralEventIds).catch(() => {});
  }
  examConnection.connected();
  if (isNovaJudgeExam() && state.session.status !== 'FINISHED') void examNoticeInbox.poll({ serverUrl: state.serverUrl, sessionId });
  void flushUploadQueue();

  if (result.requirements) {
    state.requirements = { ...state.requirements, ...result.requirements };
    for (const entry of state.recordingBuffers.values()) if (entry.sessionId === sessionId && entry.serverUrl === state.serverUrl) {
      entry.full = state.requirements.saveFullRecording === true || state.requirements.reactionEnabled === true;
      const incidents = state.requirements.saveIncidentRecording === true;
      if (entry.incidents !== incidents || !window.proctorRecordingEnabled(state.requirements)) entry.buffer.clear();
      entry.incidents = incidents;
    }
    if (!state.requirements.requireFrontCamera) {
      stopStream(state.cameraStream);
      state.cameraStream = null;
      void stopWhipChannel('DESKTOP_CAMERA').catch(error => console.warn('[camera-stop]', errorMessage(error)));
    }
    updateLocalPreviews();
  }

  for (const event of result.recordingEvents || []) markRecordingEvent(event);

  // 掉线重登后心跳会返回新会话并可能签发新桌面端令牌，保存以便后续请求使用
  if (result.desktopSessionToken) {
    state.sessionToken = result.desktopSessionToken;
    state.sessionServerOrigin = new URL(state.serverUrl).origin;
    window.proctorDesktopVoice?.start?.();
  }

  const wasLocked = window.proctorWindowPolicy(state.session).mode === 'locked';
  const previousSessionId = state.session.id;
  const accepted = acceptSessionSnapshot(result.session);
  if (accepted && acceptExamTiming(result.examTiming, sessionId) && isBrowserExam()) {
    await configureContestBrowser().catch(error => console.warn('[browser-policy]', errorMessage(error)));
    if (generation !== state.monitoringGeneration || state.session?.id !== sessionId || state.finishedScreenVisible) return;
  }
  if (state.requirements?.reactionEnabled && state.session.status !== 'FINISHED') refreshReactionClock();
  if (accepted && state.session.peripheralsBaselineFingerprint) {
    // Also covers format migrations and an unlock that happened entirely between
    // two heartbeats, without requiring the renderer to observe the locked state.
    state.baselineFingerprint = state.session.peripheralsBaselineFingerprint;
  }
  if (state.requirements?.isPublicTest && state.session.miniProgramOfflineAt && state.testMobileOfflineAt !== state.session.miniProgramOfflineAt) {
    state.testMobileOfflineAt = state.session.miniProgramOfflineAt;
    void ensureMobileReconnectQr(true);
  }
  if (isBrowserExam() && result.ojLoginRetryId && result.ojLoginRetryId !== state.ojLoginRetryId) {
    state.ojLoginRetryId = result.ojLoginRetryId;
    resetBrowserLogin();
    resetBrowserTabs();
    openContestHome();
  }
  watchScreenControl();
  if (state.session.id !== previousSessionId) {
    state.rtmpStreamingChannels = new Set();
    state.rtmpFps = {};
    state.rtmpWriteFailures = {};
    state.rtmpStreaming = false;
  }
  if (state.session.status !== 'FINISHED') {
    void window.proctorDesktopMicrophone?.acquire?.();
    startSegmentRecorders();
  }
  if (state.session.status !== 'FINISHED') {
    void startRtmpStreams();
  }
  const windowPolicy = window.proctorWindowPolicy(state.session);
  const locked = windowPolicy.mode === 'locked';
  const cheatingLocked = windowPolicy.cheating;
  if (locked) closeStartConfirmation();
  $('lockPanel').classList.toggle('hidden', !locked);
  const lockReason = state.session.lockdownReason || '检测到异常行为，等待管理员网页端解锁。';
  const lockLabel = $('lockReason');
  if (lockLabel.textContent !== lockReason) lockLabel.textContent = lockReason;
  $('cheatingActions').classList.toggle('hidden', !cheatingLocked);
  if (wasLocked && !locked && (state.session.lockdownReason || '').includes('取消')) {
    warnCandidate(state.session.lockdownReason);
  }
  const statusLabel = $('examStatus');
  const statusText = state.session.status === 'IN_EXAM' ? '考试进行中，监控正常'
    : state.session.status === 'APPROVED' ? '审核通过，等待确认开始考试' : null;
  if (!locked && statusText && statusLabel.textContent !== statusText) statusLabel.textContent = statusText;
  if (state.session.status === 'FINISHED') {
    await showFinishedScreen('本场考试已结束，无法再次进入。');
    return;
  }
  await window.proctorApi.setWindowMode(window.proctorWindowPolicy(state.session).mode);
  if (generation !== state.monitoringGeneration || state.session?.id !== sessionId || state.finishedScreenVisible) return;
  await saveRendererRecovery();
  if (wasLocked !== locked) {
    state.captureRecoveryRetries = 0;
    scheduleWindowModeCaptureRecovery();
  }
}

function recordStream(stream, channel) {
  if (!window.proctorRecordingEnabled(state.requirements)) return;
  if (!stream?.active || !state.session?.id || state.finishedScreenVisible) return;
  if (!window.MediaRecorder) {
    warnCandidate('当前客户端无法启动录像，请联系监考老师。', 'recording-unavailable');
    return;
  }
  const mimeType = window.proctorRecordingMimeTypes(state.desktopInfo?.os)
    .find((type) => MediaRecorder.isTypeSupported(type));
  const sessionId = state.session.id;
  const key = `${state.serverUrl}:${sessionId}:${channel}`;
  let entry = state.recordingBuffers.get(key);
  for (const [previous, value] of state.recordingBuffers) if (value.sessionId !== sessionId || value.serverUrl !== state.serverUrl) { value.buffer.clear(); state.recordingBuffers.delete(previous); }
  if (!entry) {
    entry = { sessionId, serverUrl: state.serverUrl, channel, full: state.requirements?.saveFullRecording === true || state.requirements?.reactionEnabled === true, incidents: state.requirements?.saveIncidentRecording === true };
    entry.buffer = window.createProctorRecordingBuffer({
      saveFull: () => entry.full,
      saveIncidents: () => entry.incidents,
      onSave: async (clip, evidenceOnly) => {
        await queueUpload(clip.blob, clip.filename, { ...clip.fields, evidenceOnly: String(evidenceOnly) }, clip.context.sessionToken, clip.context.serverUrl);
        void flushUploadQueue();
      }
    });
    state.recordingBuffers.set(key, entry);
  }
  const onError = (error) => {
    console.error('[recording]', channel, error);
    if (channel === 'DESKTOP_SCREEN') {
      warnCandidate('录像保存出现异常，正在重试；请联系监考老师。', `recording-${channel}`);
      void reportAlert('SCREEN_CAPTURE_LOST', 5, '监考录像编码或保存失败');
    }
  };
  let recording;
  try {
    recording = window.createProctorRecordingStream(stream, {
      width: channel === 'DESKTOP_SCREEN' ? 1920 : 1280, height: channel === 'DESKTOP_SCREEN' ? 1080 : 720,
      frameRate: captureProfile.recordingFrameRate, onError,
      reuseCaptureSurface: channel === 'DESKTOP_SCREEN' && captureProfile.nativeWindows7 && Boolean(window.chrome?.webview)
    });
  } catch (error) { onError(error); return; }
  const controller = window.createProctorRecordingController({
    stream: recording.stream, sourceStream: stream, channel, sessionId,
    recorderOptions: {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: channel === 'DESKTOP_SCREEN' ? captureProfile.screenBitrate : captureProfile.cameraBitrate,
      audioBitsPerSecond: captureProfile.audioBitrate
    },
    isActive: () => window.proctorRecordingEnabled(state.requirements) && !state.finishedScreenVisible && state.session?.id === sessionId &&
      window.proctorCapturePolicy(state.session, state.requirements).channels.includes(channel) &&
      stream === (channel === 'DESKTOP_SCREEN' ? state.screenStream : state.cameraStream),
    getContext: () => {
      const clock = state.reactionClock;
      const scope = `${state.serverUrl}:${state.session?.id}:${state.monitoringGeneration}`;
      const fresh = clock?.scope === scope && performance.now() - clock.checkedAt < 60_000;
      return { sessionToken: state.sessionToken, serverUrl: state.serverUrl,
        ...(fresh ? { clockOffsetMs: clock.clockOffsetMs, clockUncertaintyMs: clock.clockUncertaintyMs } : {}) };
    },
    onSave: async (blob, filename, fields, context) => {
      await entry.buffer.add({ id: fields.uploadId, startedAt: fields.startedAt, endedAt: fields.endedAt, blob, filename, fields, context });
    },
    onError, onStopped: recording.stop
  });
  state.mediaRecorders.push(controller);
}

function markRecordingEvent(event) {
  if (!state.session?.id || state.requirements?.isPublicTest || state.requirements?.saveIncidentRecording !== true) return;
  for (const entry of state.recordingBuffers.values()) {
    if (entry.sessionId === state.session.id && entry.serverUrl === state.serverUrl && entry.channel === event.channel) {
      trackRecordingSave(entry.buffer.mark(event).catch(error => console.error('[recording-evidence]', error)));
    }
  }
}

function flushRecorders() {
  state.mediaRecorders.forEach((controller) => controller.flush());
}

function startSegmentRecorders() {
  if (!window.proctorRecordingEnabled(state.requirements)) {
    for (const entry of state.recordingBuffers.values()) { entry.full = false; entry.incidents = false; entry.buffer.clear(); }
    state.recordingBuffers.clear();
    void stopRecorders(); return;
  }
  const desired = new Map(window.proctorCapturePolicy(state.session, state.requirements).channels.map((channel) => [
    channel, channel === 'DESKTOP_SCREEN' ? state.screenStream : state.cameraStream
  ]));
  state.mediaRecorders = state.mediaRecorders.filter((controller) => {
    if (!controller.stopped && controller.sessionId === state.session?.id && controller.stream.active && desired.get(controller.channel) === controller.stream) return true;
    trackRecordingSave(controller.stop());
    return false;
  });
  for (const [channel, stream] of desired) {
    if (!state.mediaRecorders.some((controller) => controller.channel === channel)) recordStream(stream, channel);
  }
}

function waitForWhipIce(peer, timeoutMs = 1000) {
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(done, timeoutMs);
    function done() {
      window.clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', changed);
      resolve();
    }
    function changed() {
      if (peer.iceGatheringState === 'complete') done();
    }
    peer.addEventListener('icegatheringstatechange', changed);
  });
}

function waitForWhipConnection(peer, timeoutMs = 15000) {
  if (peer.connectionState === 'connected') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => done(new Error('WebRTC 媒体连接超时')), timeoutMs);
    function cleanup() {
      window.clearTimeout(timer);
      peer.removeEventListener('connectionstatechange', changed);
    }
    function done(error) {
      cleanup();
      if (error) reject(error);
      else resolve();
    }
    function changed() {
      if (peer.connectionState === 'connected') done();
      if (peer.connectionState === 'failed' || peer.connectionState === 'closed') {
        done(new Error('WebRTC 媒体连接失败（' + peer.connectionState + '）'));
      }
    }
    peer.addEventListener('connectionstatechange', changed);
  });
}

function preferWhipH264(transceiver) {
  window.proctorPreferH264(transceiver);
}

function whipEncoding(channel) {
  const screen = channel === 'DESKTOP_SCREEN';
  return {
    maxBitrate: screen ? captureProfile.screenLiveBitrate : captureProfile.cameraLiveBitrate,
    maxFramerate: screen ? captureProfile.frameRate : captureProfile.cameraFrameRate,
  };
}

async function configureWhipSender(sender, channel) {
  const parameters = sender.getParameters();
  if (!parameters.encodings?.length) parameters.encodings = [{}];
  Object.assign(parameters.encodings[0], whipEncoding(channel));
  // Screen text must not blur when congestion requires adaptation. Cameras
  // can trade resolution for motion; keep their bandwidth below the screen.
  parameters.degradationPreference = channel === 'DESKTOP_SCREEN' ? 'maintain-resolution' : 'maintain-framerate';
  try {
    await sender.setParameters(parameters);
  } catch {
    // Older Chromium versions may reject this optional preference. Retain
    // bitrate/fps limits even when that individual option is unsupported.
    delete parameters.degradationPreference;
    await sender.setParameters(parameters).catch(() => {});
  }
}

function whipEndpoint(sessionId, channel) {
  return apiUrl('/api/client/whip?sessionId=' + encodeURIComponent(sessionId) + '&channel=' + encodeURIComponent(channel));
}

async function publishDesktopWhip(channel, stream, attempt) {
  const peer = new RTCPeerConnection({
    iceServers: [],
    bundlePolicy: 'max-bundle'
  });
  const endpoint = whipEndpoint(attempt.sessionId, channel);
  const token = attempt.sessionToken;
  const headers = {
    'x-proctor-client': 'desktop', 'x-proctor-session-token': token, authorization: 'Bearer ' + token
  };
  let resourceEndpoint = '';
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    peer.close();
    if (resourceEndpoint) {
      const abort = new AbortController();
      const timer = window.setTimeout(() => abort.abort(), 5000);
      await fetch(resourceEndpoint, { method: 'DELETE', keepalive: true, headers, signal: abort.signal }).catch(() => {});
      window.clearTimeout(timer);
    }
  };
  const abort = () => { void stop(); };
  attempt.abort.signal.addEventListener('abort', abort, { once: true });
  const timeout = window.setTimeout(() => attempt.abort.abort(), 20000);
  try {
  if (attempt.abort.signal.aborted) throw new Error('推流已取消');
  const track = stream?.getVideoTracks?.()[0];
  if (!track || track.readyState !== 'live') throw new Error(channel + ' 没有可用的视频轨道');
  try { track.contentHint = channel === 'DESKTOP_SCREEN' ? 'text' : 'motion'; } catch {}
  const transceiver = peer.addTransceiver(track, {
    direction: 'sendonly', streams: [stream],
    sendEncodings: [whipEncoding(channel)]
  });
  preferWhipH264(transceiver);
  await configureWhipSender(transceiver.sender, channel);
  for (const audio of stream.getAudioTracks?.() || []) {
    if (audio.readyState !== 'live') continue;
    peer.addTransceiver(audio, { direction: 'sendonly', streams: [stream], sendEncodings: [{ maxBitrate: captureProfile.audioBitrate }] });
  }

  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);
  await waitForWhipIce(peer);
  const localSdp = peer.localDescription?.sdp;
  if (!localSdp) {
    peer.close();
    throw new Error('浏览器未生成 WebRTC SDP');
  }

  const authHeaders = {
    'content-type': 'application/sdp',
    accept: 'application/sdp',
    ...headers
  };
  const response = await fetch(endpoint, { method: 'POST', headers: authHeaders, body: localSdp, signal: attempt.abort.signal });
  if (!response.ok) {
    const message = await response.text().catch(() => '');
    peer.close();
    throw new Error(message || 'WebRTC 建连失败（' + response.status + '）');
  }

  const location = response.headers.get('location');
  resourceEndpoint = location ? new URL(location, endpoint).toString() : '';
  if (resourceEndpoint && new URL(resourceEndpoint).origin !== new URL(endpoint).origin) {
    resourceEndpoint = '';
    throw new Error('推流资源地址不属于监考服务器');
  }
  const answer = await response.text();
  await peer.setRemoteDescription({ type: 'answer', sdp: answer });
  await waitForWhipConnection(peer);
  if (attempt.abort.signal.aborted) throw new Error('推流已取消');
  return { peer, stream, stop };
  } catch (error) {
    // Remove a late-created resource even if cancellation already closed the peer.
    stopped = false;
    await stop();
    throw error;
  } finally {
    window.clearTimeout(timeout);
    attempt.abort.signal.removeEventListener('abort', abort);
  };
}

function clearWhipReconnect(channel) {
  const timer = state.whipReconnectTimers.get(channel);
  if (timer) window.clearTimeout(timer);
  state.whipReconnectTimers.delete(channel);
}

function scheduleWhipReconnect(channel) {
  const policy = window.proctorCapturePolicy(state.session, state.requirements);
  if (!policy.channels.includes(channel) || state.whipReconnectTimers.has(channel)) return;
  const timer = window.setTimeout(() => {
    state.whipReconnectTimers.delete(channel);
    void startRtmpStreams();
  }, 2500);
  state.whipReconnectTimers.set(channel, timer);
}

function setWhipChannelStatus(channel, connected) {
  if (connected) state.rtmpStreamingChannels.add(channel);
  else state.rtmpStreamingChannels.delete(channel);
  state.rtmpStreaming = state.rtmpStreamingChannels.size > 0;
  const status = connected ? 'WebRTC 直播中 · 1080p/30fps' : 'WebRTC 正在重连';
  setPreviewStatus(channel === 'DESKTOP_SCREEN' ? 'screenPreviewStatus' : 'cameraPreviewStatus', status);
}

async function stopWhipChannel(channel) {
  clearWhipReconnect(channel);
  const attempt = state.whipAttempts.get(channel);
  state.whipAttempts.delete(channel);
  state.whipStartingChannels.delete(channel);
  attempt?.abort.abort();
  const publisher = state.whipPublishers.get(channel);
  state.whipPublishers.delete(channel);
  state.rtmpStreamingChannels.delete(channel);
  state.rtmpStreaming = state.rtmpStreamingChannels.size > 0;
  if (publisher) await publisher.stop().catch(() => {});
}

async function startWhipChannel(channel, stream, attempt) {
  clearWhipReconnect(channel);
  try {
    const publisher = await publishDesktopWhip(channel, stream, attempt);
    if (state.whipAttempts.get(channel) !== attempt || state.finishedScreenVisible || state.session?.id !== attempt.sessionId ||
        !window.proctorCapturePolicy(state.session, state.requirements).channels.includes(channel)) {
      await publisher.stop();
      return;
    }
    state.whipPublishers.set(channel, publisher);
    setWhipChannelStatus(channel, true);
    publisher.peer.addEventListener('connectionstatechange', () => {
      if (state.whipPublishers.get(channel) !== publisher) return;
      const connectionState = publisher.peer.connectionState;
      if (connectionState === 'connected') {
        setWhipChannelStatus(channel, true);
      } else if (connectionState === 'failed' || connectionState === 'closed') {
        state.whipPublishers.delete(channel);
        void publisher.stop();
        setWhipChannelStatus(channel, false);
        scheduleWhipReconnect(channel);
      }
    });
  } catch (error) {
    if (state.whipAttempts.get(channel) !== attempt || attempt.abort.signal.aborted || state.finishedScreenVisible) return;
    console.warn('[webrtc:' + channel + ']', errorMessage(error));
    setWhipChannelStatus(channel, false);
    scheduleWhipReconnect(channel);
  }
}

async function startRtmpStreams() {
  if (!state.session?.id || state.session.status === 'FINISHED' || state.finishedScreenVisible || state.captureRecoveryBusy) return;
  if (state.rtmpStreamingSessionId !== state.session.id) {
    void stopWhipPublishers();
    state.rtmpStreamingSessionId = state.session.id;
  }

  const available = new Map([
    ['DESKTOP_SCREEN', screenCaptureLive() ? state.screenStream : null],
    ['DESKTOP_CAMERA', state.requirements?.requireFrontCamera && cameraCaptureLive() ? state.cameraStream : null]
  ]);
  for (const [channel, publisher] of state.whipPublishers) {
    if (available.get(channel) !== publisher.stream) void stopWhipChannel(channel);
  }
  const pending = [...available.entries()].filter(
    ([channel, stream]) => stream && !state.whipPublishers.has(channel) && !state.whipStartingChannels.has(channel)
  );
  if (!pending.length) return;

  const sessionId = state.session.id;
  pending.forEach(([channel]) => state.whipStartingChannels.add(channel));
  await Promise.allSettled(
    pending.map(async ([channel, stream]) => {
      const attempt = { sessionId, sessionToken: state.sessionToken, abort: new AbortController() };
      state.whipAttempts.set(channel, attempt);
      try {
        await startWhipChannel(channel, stream, attempt);
      } finally {
        if (state.whipAttempts.get(channel) === attempt) {
          state.whipAttempts.delete(channel);
          state.whipStartingChannels.delete(channel);
        }
      }
    })
  );
}

async function stopWhipPublishers() {
  state.whipReconnectTimers.forEach((timer) => window.clearTimeout(timer));
  state.whipReconnectTimers.clear();
  state.whipStartingChannels.clear();
  state.whipAttempts.forEach((attempt) => attempt.abort.abort());
  state.whipAttempts.clear();
  const publishers = [...state.whipPublishers.values()];
  state.whipPublishers.clear();
  state.rtmpStreamingChannels = new Set();
  state.rtmpStreaming = false;
  await Promise.all(publishers.map((publisher) => publisher.stop().catch(() => {})));
}

async function stopRtmpStreams() {
  const stopped = stopWhipPublishers();
  state.rtmpStreamingSessionId = '';
  state.rtmpFps = {};
  state.rtmpWriteFailures = {};
  await stopped;
}

function stopRecorders() {
  const buffers = [...state.recordingBuffers.entries()];
  const pending = state.mediaRecorders.map((controller) => trackRecordingSave(controller.stop()));
  state.mediaRecorders = [];
  return Promise.allSettled(pending).then(() => {
    if (!state.session || state.session.status === 'FINISHED') {
      for (const [key, entry] of buffers) if (state.recordingBuffers.get(key) === entry) {
        entry.buffer.clear();
        state.recordingBuffers.delete(key);
      }
    }
  });
}

function trackRecordingSave(promise) {
  state.recordingSaves.add(promise);
  void promise.then(() => state.recordingSaves.delete(promise), () => state.recordingSaves.delete(promise));
  return promise;
}

function stopMonitoringTimers() {
  window.proctorDesktopVoice?.stop?.();
  window.proctorDesktopMicrophone?.stop?.();
  stopExamConnectionDisplay();
  state.monitoringGeneration += 1;
  window.clearTimeout(state.captureRecoveryTimer);
  state.captureRecoveryTimer = 0;
  state.captureRecoveryRetries = 0;
  evidenceFlushTimers.forEach((timer) => window.clearTimeout(timer));
  evidenceFlushTimers.clear();
  void window.proctorApi.stopNetworkDomainMonitor();
  clearInterval(state.heartbeatTimer);
  clearInterval(state.mediaStateTimer);
  clearInterval(state.liveFrameTimer);
  state.heartbeatTimer = 0;
  // Final chunks arrive asynchronously after stop(); keep draining saved evidence.
  ensureUploadFlushTimer();
  state.mediaStateTimer = 0;
  state.liveFrameTimer = 0;
  state.monitoringSessionId = '';
  state.monitoringStarting = false;
  resetMobileReconnectQr();
  stopStream(state.screenStream);
  stopStream(state.cameraStream);
  state.screenStream = null;
  state.cameraStream = null;
  updateLocalPreviews();
  void stopRtmpStreams();
  stopReconnectLoop();
}

window.addEventListener('online', () => {
  state.heartbeatRetryAt = 0;
  state.uploadFlushRetryAt = 0;
  void flushUploadQueue();
  void flushPendingAlerts();
  void heartbeatTick();
  if (!state.session && !state.loginResetting) void checkServerConnection().catch(() => {});
});

window.addEventListener('offline', () => {
  if (!state.session || state.session.status === 'FINISHED' || state.finishedScreenVisible) return;
  setOfflineStatus(new Error('本地网络已断开'));
  startReconnectLoop();
});

$('networkReconnectNow').addEventListener('click', () => { state.heartbeatRetryAt = 0; void heartbeatTick(); });
$('networkWarningDismiss').addEventListener('click', () => examConnection.dismiss());

window.addEventListener('beforeunload', (event) => {
  if (state.mediaRecorders.some((controller) => !controller.stopped)) {
    void stopRecorders();
    stopMonitoringTimers();
  }
  if (!state.recordingSaves.size && !state.uploadFallback.size) return;
  // Native close and macOS Quit must obey the same final-chunk rule as Exit.
  event.preventDefault();
  event.returnValue = false;
  warnCandidate('最后的录像片段仍在保存，请稍候再退出客户端。', 'recording-close');
});

window.addEventListener('blur', async () => {
  if (permissionRefreshOnFocus && !state.session) permissionWindowBlurred = true;
  if (!state.session || state.session.status === 'FINISHED') return;
  // The main process intentionally focuses its broadcast window. That focus
  // change must not be reported as a candidate switching away from the exam.
  if (await window.proctorApi.isScreenControlDisplaying().catch(() => false)) return;
  await reportAlert('SCREEN_SWITCH', 4, '客户端窗口失去焦点，疑似切屏', true);
});

const performPermissionAction = window.createPermissionActions({
  api: {
    ...window.proctorApi,
    getSecurityCapabilities: async () => (await refreshPermissionStatus()).capabilities,
    requestNetworkDomainPermission: () => readPermissionDomainStatus(() => window.proctorApi.requestNetworkDomainPermission())
  },
  requestLocalNetwork: requestLocalNetworkPermission,
  hosts: currentServerHosts,
  probeMedia: probeMediaDevice,
  probeScreen: async () => {
    const scope = permissionContextKey();
    const current = () => scope === permissionContextKey() && !state.loginResetting && !state.session;
    const info = state.desktopInfo || await window.proctorApi.getDesktopInfo();
    if (!current()) throw new Error('客户端状态已改变，请重新检测');
    state.desktopInfo = info;
    configureCaptureProfile(state.desktopInfo.os);
    const result = await probeScreenCaptureFrame();
    if (!current()) throw new Error('客户端状态已改变，请重新检测');
    state.screenCaptureProbe = result;
    if (!result.ok) throw new Error(result.reason || '屏幕采集实测失败');
  }
});

async function readPermissionDomainStatus(probe) {
  const scope = permissionContextKey();
  const status = await probe();
  const snapshot = state.permissionSnapshot;
  if (scope === permissionContextKey() && snapshot?.scope === scope && snapshot.capabilities) {
    snapshot.capabilities.networkDomainStatus = status;
    snapshot.capabilities.networkScan = ['ready', 'limited'].includes(status.state);
  }
  return status;
}

async function openPermissionTarget(target) {
  if (permissionRequestTarget || setupActionActive || state.loginResetting || state.session) return;
  const scope = permissionContextKey();
  const current = () => scope === permissionContextKey() && !state.loginResetting && !state.session;
  permissionRequestTarget = target;
  if (state.permissionSnapshot?.scope === scope) state.permissionSnapshot.checkedAt = 0;
  updateSetupButtons();
  lastPermissionTarget = target;
  permissionRefreshOnFocus = true;
  permissionWindowBlurred = false;
  const cards = [...$('capabilityPanel').querySelectorAll('[data-permission]')];
  for (const card of cards) {
    card.setAttribute('aria-disabled', 'true');
    if (card.dataset.permission === target) {
      card.setAttribute('aria-busy', 'true');
      card.classList.add('loading');

    }
  }
  setPermissionHint('正在申请或检测所选权限，请完成弹出的系统授权。');
  let message = '';
  try {
    message = await performPermissionAction(target);
  } catch (error) {
    console.error('[permissions]', error);
    if (current()) showError(error, '权限申请未完成，请再次点击对应卡片重试');
  } finally {
    permissionRequestTarget = '';
    let refreshFailed = false;
    if (current()) await refreshPermissionCards(message).catch(() => {
      if (!current()) return;
      refreshFailed = true;
      capabilityPanelMarkup = '';
      setPermissionHint(message || '权限状态刷新失败，请再次点击卡片重试。');
    });
    for (const card of cards) {
      card.setAttribute('aria-disabled', 'false');
      card.setAttribute('aria-busy', 'false');
      card.classList.remove('loading');
      if (refreshFailed && card.dataset.permission === target) card.querySelector('span').textContent = '检测失败';
    }
    updateSetupButtons();
  }
}

window.addEventListener('focus', () => {
  if (!permissionRefreshOnFocus || !permissionWindowBlurred || state.loginResetting || state.session) return;
  const scope = permissionContextKey();
  clearTimeout(permissionFocusTimer);
  permissionFocusTimer = window.setTimeout(() => {
    permissionRefreshOnFocus = false;
    permissionWindowBlurred = false;
    if (scope !== permissionContextKey() || permissionRequestTarget || setupActionActive || state.loginResetting || state.session) return;
    if (lastPermissionTarget === 'network') {
      void checkServerConnection().then(() => refreshPermissionCards()).catch(() => {});
    } else if (lastPermissionTarget === 'domain') {
      void readPermissionDomainStatus(() => window.proctorApi.startNetworkDomainMonitor())
        .then(() => refreshPermissionCards()).catch(() => {});
    } else if (lastPermissionTarget === 'activeWindow') {
      void refreshPermissionStatus().catch(() => {});
    } else {
      void refreshPermissionCards().catch(() => {});
    }
  }, 300);
});

enableMonitorPreviewDrag();
enableMonitorPreviewRestoreDrag();
$('clientUpdateDownload').addEventListener('click', () => {
  $('clientUpdateDownload').disabled = true;
  void window.proctorApi.downloadClientUpdate().catch(() => {})
    .finally(() => { $('clientUpdateDownload').disabled = false; });
});
$('clientUpdateRetry').addEventListener('click', () => void ensureLatestClient('retry'));
$('clientUpdateExit').addEventListener('click', () => void window.proctorApi.quitApp().catch(showError));
document.addEventListener('dragover', (event) => event.preventDefault());
document.addEventListener('drop', (event) => event.preventDefault());
void (async () => {
  window.proctorApi.onNovaJudgeSubmitStatus?.(renderNovaJudgeSubmit);
  await window.proctorApi.getNovaJudgeSubmitStatus?.().then(renderNovaJudgeSubmit);
  state.desktopInfo = await window.proctorApi.getDesktopInfo();
  configureCaptureProfile(state.desktopInfo.os);
  const saved = await window.proctorApi.getRendererRecovery?.();
  if (saved) {
    const recoveryVersion = state.loginContextVersion;
    // Keep retrying the SAME backend/session during a temporary network outage.
    // A renderer crash must not choose another server or create another login.
    const resume = async () => {
      if (recoveryVersion !== state.loginContextVersion || state.loginResetting || state.sessionRevoked) return;
      try { await restoreRendererRecovery(saved); }
      catch (error) {
        if (/客户端会话令牌无效或已过期|未找到有效客户端会话|客户端会话不存在/.test(errorMessage(error))) await handleRevokedClientSession();
        if (state.sessionRevoked || state.finishedScreenVisible || !state.sessionToken) { $('app').inert = false; return; }
        console.warn('[renderer-recovery]', errorMessage(error));
        window.setTimeout(() => void resume(), 3000);
      }
    };
    await resume();
    return;
  }
  // A renderer hot reload starts on the setup page. Clear the previous exam's
  // browser scope before probing /api/health, then initialise in order so the
  // host allowlist cannot race the connection and permission checks.
  await window.proctorApi.setContestScope('', '').catch(() => {});
  window.proctorApi.onClientUpdate(renderClientUpdate);
  await ensureLatestClient('startup');
  await refreshPermissionStatus().then(() => updateSetupButtons()).catch(() => {});
})();
$('permissionBtn').addEventListener('click', () => void runWithButtonBusy('permissionBtn', '检测中...', detectMedia));
$('submitCliRetry').addEventListener('click', () => void window.proctorApi.retryNovaJudgeSubmit());
$('permissionStatusBtn').addEventListener('click', async () => {
  await runWithButtonBusy('permissionStatusBtn', '检测中...', detectSystemPermissions);
});
$('capabilityPanel').addEventListener('click', (event) => {
  const card = event.target.closest('[data-permission]');
  if (!card) return;
  void openPermissionTarget(card.dataset.permission);
});
$('capabilityPanel').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const card = event.target.closest('[data-permission]');
  if (!card) return;
  event.preventDefault();
  void openPermissionTarget(card.dataset.permission);
});
$('networkPermissionBtn').addEventListener('click', async () => {
  await runWithButtonBusy('networkPermissionBtn', '打开中...', async () => {
    await requestLocalNetworkPermission();
    await refreshPermissionStatus('已重新检测本地网络权限。').catch(() => null);
  });
});
$('screenPermissionBtn').addEventListener('click', async () => {
  await runWithButtonBusy('screenPermissionBtn', '打开中...', async () => {
    await window.proctorApi.openMacPrivacyPane('screen').catch(() => false);
    await refreshPermissionStatus('授权后请完全退出并重新打开客户端，再点击“检测屏幕与音视频”。').catch(() => null);
  });
});
$('cameraPermissionBtn').addEventListener('click', async () => {
  await runWithButtonBusy('cameraPermissionBtn', '打开中...', async () => {
    const status = await window.proctorApi.getSystemPermissionStatus();
    if (status.platform === 'darwin') {
      const prompted = await window.proctorApi.askMacMediaAccess('camera').catch(() => false);
      if (!prompted) await window.proctorApi.openMacPrivacyPane('camera').catch(() => false);
    }
    if (status.platform === 'win32') await window.proctorApi.openWindowsPrivacyPane('camera').catch(() => false);
    await refreshPermissionStatus('摄像头授权后可重新点击“检测屏幕与音视频”。').catch(() => null);
  });
});
$('microphonePermissionBtn').addEventListener('click', async () => {
  await runWithButtonBusy('microphonePermissionBtn', '打开中...', async () => {
    const status = await window.proctorApi.getSystemPermissionStatus();
    if (status.platform === 'darwin') {
      const prompted = await window.proctorApi.askMacMediaAccess('microphone').catch(() => false);
      if (!prompted) await window.proctorApi.openMacPrivacyPane('microphone').catch(() => false);
    }
    if (status.platform === 'win32') await window.proctorApi.openWindowsPrivacyPane('microphone').catch(() => false);
    await refreshPermissionStatus('麦克风授权后请重新点击“检测屏幕与音视频”。').catch(() => null);
  });
});
$('accessibilityPermissionBtn').addEventListener('click', async () => {
  await runWithButtonBusy('accessibilityPermissionBtn', '打开中...', async () => {
    const prompted = await window.proctorApi.promptMacAccessibility().catch(() => false);
    if (!prompted) await window.proctorApi.openMacPrivacyPane('accessibility').catch(() => false);
    await refreshPermissionStatus('辅助功能授权后请完全退出并重新打开客户端。').catch(() => null);
  });
});
$('adminRelaunchBtn').addEventListener('click', () => {
  void window.proctorApi.relaunchAsAdmin().catch(showError);
});
$('pairBtn').addEventListener('click', () => void runWithButtonBusy('pairBtn', '检测中...', enterLogin));
$('qrLoginBtn').addEventListener('click', () => void runWithButtonBusy('qrLoginBtn', '生成中...', () => {
  selectLoginMethod('qr');
  if (!state.pairCode || !state.pairPollToken) return createPair();
}));
$('credentialLoginBtn').addEventListener('click', () => {
  if (setupActionActive || permissionRequestTarget || state.loginResetting || state.session) return;
  clearInterval(state.pairTimer); state.pairTimer = 0; state.pairCode = ''; state.pairPollToken = '';
  selectLoginMethod('credentials'); $('loginStatus').textContent = ''; $('loginExamCode').focus();
});
$('credentialForm').addEventListener('submit', (event) => { event.preventDefault(); void runWithButtonBusy('credentialSubmitBtn', '登录中...', submitCredentialLogin); });
$('loginBackBtn').addEventListener('click', () => {
  if (state.session) return;
  void runWithButtonBusy('loginBackBtn', '返回中...', () => { $('loginPassword').value = ''; return resetWaitingLogin('已返回环境检测，请重新生成登录二维码'); });
});
$('refreshPairBtn').addEventListener('click', () => void runWithButtonBusy('refreshPairBtn', '刷新中...', createPair));
$('cancelLoginRequestBtn').addEventListener('click', () => void runWithButtonBusy('cancelLoginRequestBtn', '取消中...', cancelLoginRequest));
$('monitorPreviewHide').addEventListener('click', (event) => { event.stopPropagation(); hideMonitorPreview(); });
$('monitorPreviewRestore').addEventListener('click', () => {
  if (state.monitorPreviewRestoreDragged) {
    state.monitorPreviewRestoreDragged = false;
    return;
  }
  restoreMonitorPreview();
});
$('browserRefreshBtn').addEventListener('click', refreshContestPage);
$('examNoticeConfirm').addEventListener('click', () => void examNoticeInbox.confirm());
$('browserBackBtn').addEventListener('click', () => navigateContestHistory('back'));
$('browserForwardBtn').addEventListener('click', () => navigateContestHistory('forward'));
$('browserZoomInBtn').addEventListener('click', () => setContestZoom(state.browserZoomFactor + 0.1));
$('browserZoomOutBtn').addEventListener('click', () => setContestZoom(state.browserZoomFactor - 0.1));
$('examBrowserNewTab').addEventListener('click', () => openBrowserTab());
$('examBrowserDuplicateTab').addEventListener('click', () => openBrowserTab(state.activeBrowserTab?.url));
$('browserUrl').addEventListener('copy', (event) => event.preventDefault());
$('browserUrl').addEventListener('contextmenu', (event) => event.preventDefault());
$('browserUrl').addEventListener('dragstart', (event) => event.preventDefault());
$('testDisconnectBtn').addEventListener('click', () => void testDesktopDisconnect().catch(showError));
$('mobileReconnectQrRefresh').addEventListener('click', () => void ensureMobileReconnectQr(true));
$('novaJudgeRetryBtn').addEventListener('click', () => { resetBrowserLogin(); resetBrowserTabs(); openContestHome(); });
$('startBtn').addEventListener('click', () => openStartConfirmation());
$('startConfirmCancel').addEventListener('click', closeStartConfirmation);
$('startConfirmSubmit').addEventListener('click', () => void startExam().catch(showError));
$('finishBtn').addEventListener('click', () => void finishExam().catch(showError));
$('finishConfirmInput').addEventListener('input', () => {
  $('finishConfirmSubmit').disabled = $('finishConfirmInput').value.trim() !== $('finishConfirmExpected').textContent;
});
$('finishConfirmInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !$('finishConfirmSubmit').disabled) $('finishConfirmSubmit').click();
});
$('finishConfirmCancel').addEventListener('click', () => $('finishConfirmModal').classList.add('hidden'));
$('finishConfirmSubmit').addEventListener('click', () => void confirmFinishExam().catch((error) => {
  showError(error);
  $('finishConfirmSubmit').disabled = $('finishConfirmInput').value.trim() !== $('finishConfirmExpected').textContent;
}));
$('exitExamBtn').addEventListener('click', async () => {
  $('exitExamBtn').disabled = true;
  $('exitExamBtn').textContent = '正在保存录像…';
  try {
    await stopRecorders();
    await Promise.allSettled([...state.recordingSaves]);
    if (state.uploadFallback.size) throw new Error('录像尚未保存到本地磁盘，请等待上传完成后再退出');
    await window.proctorApi.setWindowMode('exit');
  } catch (error) {
    $('exitExamBtn').disabled = false;
    $('exitExamBtn').textContent = '退出考试';
    showError(error, '客户端退出失败');
  }
});
$('appealCheatingBtn').addEventListener('click', () => void appealCheating().catch(showError));
$('appealCancel').addEventListener('click', () => $('appealModal').classList.add('hidden'));
$('appealSubmit').addEventListener('click', () => void submitCheatingAppeal());
$('acceptCheatingBtn').addEventListener('click', () => void finishCheatingExam().catch(showError));

async function testDesktopDisconnect() {
  if (state.testDisconnecting || !state.requirements?.isPublicTest || !state.session?.id) return;
  state.testDisconnecting = true;
  $('testDisconnectBtn').disabled = true;
  $('testDisconnectBtn').textContent = '正在断开连接…';
  const session = state.session, requirements = state.requirements;
  stopMonitoringTimers();
  try {
    const pair = await api('/api/client/test-disconnect', { method: 'POST', body: JSON.stringify({ sessionId: session.id, deviceId: state.desktopInfo.deviceId, side: 'DESKTOP' }) });
    await stopRecorders();
    await stopRtmpStreams();
    await window.proctorApi.stopRtmpStreams().catch(() => {});
    await window.proctorApi.stopRtmpPipes().catch(() => {});
    await resetWaitingLogin('断网重连测试：已退出连接，请用手机扫描二维码恢复。二维码两分钟有效，原会话保留。');
    $('ojView').src = 'about:blank';
    state.pairCode = pair.pairCode;
    state.pairPollToken = pair.pollToken;
    await showPair(pair);
    $('pairTitle').textContent = '断网重连测试';
    $('pairStatus').textContent = '已退出当前连接。请使用手机扫码恢复，原体验计时继续。二维码两分钟有效。';
  } catch (error) {
    if (state.session?.id === session.id) await startSubmittedMonitoring(session, requirements).catch(() => {});
    throw error;
  } finally {
    state.testDisconnecting = false;
    $('testDisconnectBtn').disabled = false;
    $('testDisconnectBtn').textContent = '断网重连测试';
  }
}
