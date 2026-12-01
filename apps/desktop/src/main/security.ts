import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { hostname, platform, release, userInfo } from 'node:os';
import { basename, join, normalize } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync, existsSync, lstatSync, readlinkSync, renameSync, rmSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { app } from 'electron';
import { getNetworkDomainStatus, networkRemotes } from './network-domains';
import { installedProcessPolicy, trustedProcessExecutable } from './process-policy';
import { readClientWindowsElevation, type ElevationStatus } from './windows-elevation';
import { writeStartupDiagnostic } from './startup';
import { physicalUsbIdentity, windowsUsbFingerprint, type WindowsUsbInventorySample } from './windows-usb-identity';

function windowsTokenProbe() {
  return app.isPackaged
    ? join(process.resourcesPath, 'security', 'token-probe.exe')
    : join(__dirname, '../../native/windows-token', process.arch, 'token-probe.exe');
}

function windowsInventoryProbe() {
  return app.isPackaged
    ? join(process.resourcesPath, 'security', 'inventory-probe.exe')
    : join(__dirname, '../../native/windows-inventory', process.arch, 'inventory-probe.exe');
}

export function windowsScreenCapturePath() {
  return app.isPackaged
    ? join(process.resourcesPath, 'security', 'screen-capture.exe')
    : join(__dirname, '../../native/windows-capture', process.arch, 'screen-capture.exe');
}

interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
  error: string;
}

interface ProcessEntry {
  pid: number;
  name: string;
  executable?: string;
  command?: string;
}

function execResult(command: string, args: string[] = [], timeout = 5000) {
  return new Promise<ExecResult>((resolve) => {
    execFile(command, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      env: process.platform === 'darwin' ? { ...process.env, LANG: 'C', LC_ALL: 'C' } : process.env }, (error, stdout, stderr) => {
      const failure = error as (NodeJS.ErrnoException & { code?: number | string }) | null;
      resolve({
        stdout: stdout || '',
        stderr: stderr || '',
        code: typeof failure?.code === 'number' ? failure.code : error ? 1 : 0,
        error: error?.message || ''
      });
    });
  });
}

function exec(command: string, args: string[] = [], timeout = 5000) {
  return execResult(command, args, timeout).then((result) => {
    if (result.code !== 0) throw new Error(result.error || result.stderr || `${command} 执行失败`);
    return result.stdout;
  });
}

function normalized(value: string) {
  return value.toLowerCase();
}

function withExeExtension(name: string) {
  const lower = normalized(name.trim());
  if (!lower) return lower;
  return lower.endsWith('.exe') ? lower : `${lower}.exe`;
}

function appBundleName(value: string) {
  const match = value.match(/\/([^/]+)\.app\//);
  return match?.[1] || '';
}

function processDisplayName(entry: ProcessEntry) {
  return appBundleName(entry.executable || '') || appBundleName(entry.command || '') || entry.name || `PID ${entry.pid}`;
}

function uniqueProcessNames(entries: ProcessEntry[]) {
  return Array.from(new Set(entries.map(processDisplayName))).slice(0, 60);
}

let processPolicy: ReturnType<typeof installedProcessPolicy> | null = null;
function clientProcessPolicy() {
  // The installed ASAR policy is immutable until the application is updated.
  return processPolicy ??= installedProcessPolicy(join(__dirname, '../renderer/process-policy.json'));
}

async function isAllowedProcessEntry(entry: ProcessEntry) {
  if (entry.pid === process.pid) return true;
  // The Chinese product name no longer matches the legacy "proctor" needles.
  // Trust our exact binaries, not every process containing the same display name.
  const executable = normalized(normalize(entry.executable || ''));
  const ownBinaries = [process.execPath, process.resourcesPath && join(process.resourcesPath, 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'), process.platform === 'win32' && windowsTokenProbe(), process.platform === 'win32' && windowsInventoryProbe(), process.platform === 'win32' && windowsScreenCapturePath()]
    .filter((value): value is string => Boolean(value)).map((value) => normalized(normalize(value)));
  if (entry.executable && ownBinaries.includes(executable)) return true;
  if (process.platform === 'darwin' && process.resourcesPath) {
    const bundleRoot = process.resourcesPath.match(/^(.*\.app)\/Contents\/Resources$/)?.[1];
    if (bundleRoot) {
      const mainName = basename(process.execPath);
      const names = ['', ' (Renderer)', ' (GPU)', ' (Plugin)'].map(suffix => `${mainName} Helper${suffix}`);
      if (names.some(name => entry.executable === `${bundleRoot}/Contents/Frameworks/${name}.app/Contents/MacOS/${name}`)) return true;
    }
  }
  return trustedProcessExecutable(entry, process.platform, clientProcessPolicy());
}

function parseCsvLine(line: string) {
  const fields: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const next = line[index + 1];
    if (char === '"' && quoted && next === '"') {
      current += '"';
      index += 1;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (char === ',' && !quoted) {
      fields.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  fields.push(current);
  return fields.map((field) => field.trim());
}

function parsePidRows(output: string) {
  const rows = new Map<number, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
    if (!match) continue;
    rows.set(Number(match[1]), match[2]);
  }
  return rows;
}

function readDeviceId(file: string) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size > 256) return undefined;
  const value = readFileSync(file, 'utf8').trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) return value;
  return undefined;
}

let currentDeviceId: string | undefined;
export function getDeviceId() {
  if (currentDeviceId) return currentDeviceId;
  const dir = app.getPath('userData');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'device-id');
  const saved = readDeviceId(file);
  if (saved) return (currentDeviceId = saved);
  let nativeId: string | undefined;
  if (app.isPackaged && (process.platform === 'darwin' || process.platform === 'win32')) {
    // Keep an existing Electron ID first, then recover the ID of a wx install
    // for users who are opening the Electron client for the first time.
    const native = process.platform === 'darwin' ? join('org.cwnupaa.proctor', 'wkwebview') : '程序设计算法协会监考客户端';
    try { nativeId = readDeviceId(join(app.getPath('appData'), native, 'device-id')); }
    catch { /* A previous installation may not have a readable profile. */ }
  }
  const id = nativeId ?? randomUUID();
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, id, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } catch (error) {
    // Windows can hold the destination during startup. If another process
    // already wrote a valid ID, keep it and preserve the existing device binding.
    try {
      const existing = readDeviceId(file);
      if (existing) return (currentDeviceId = existing);
    } catch { /* Keep the original persistence error for diagnostics. */ }
    throw error;
  } finally {
    try { rmSync(temporary, { force: true }); } catch { /* The identity file is independent of temporary file cleanup. */ }
  }
  return (currentDeviceId = id);
}

export function getDesktopInfo() {
  return {
    deviceId: getDeviceId(),
    hostname: hostname(),
    os: `${platform()} ${release()}`,
    clientVersion: app.getVersion()
  };
}

let pendingProcesses: Promise<ProcessEntry[]> | null = null;
async function listProcessEntries(): Promise<ProcessEntry[]> {
  if (pendingProcesses) return pendingProcesses;
  const pending = readProcessEntries();
  pendingProcesses = pending;
  try { return await pending; }
  finally { if (pendingProcesses === pending) pendingProcesses = null; }
}

async function readProcessEntries(): Promise<ProcessEntry[]> {
  if (process.platform === 'win32') {
    const output = await exec(windowsInventoryProbe(), ['processes']);
    const entries = output
      .split(/\r?\n/)
      .map((line) => parseCsvLine(line))
      .filter((fields) => fields[0] !== 'Id')
      .map((fields) => {
        const pid = /^\d+$/.test(fields[0]) ? Number(fields[0]) : NaN;
        const kernel = [0, 4].includes(pid) && ['system', 'system idle process', 'idle'].includes(normalized(fields[1] || ''));
        return { pid, name: kernel ? fields[1] : fields[1] ? withExeExtension(fields[1]) : '',
          executable: fields[2] || undefined, command: fields[2] || undefined };
      })
      .filter((entry) => entry.name && Number.isSafeInteger(entry.pid) && entry.pid >= 0);
    if (!entries.length) throw new Error('进程检测未读取到有效的进程列表，请重新检测或检查系统组件。');
    return entries;
  }
  const [commOutput, argsOutput] = await Promise.all([
    exec('/bin/ps', ['-axo', 'pid=,comm=']),
    exec('/bin/ps', ['-axo', 'pid=,args='])
  ]);
  const commands = parsePidRows(commOutput);
  const args = parsePidRows(argsOutput);
  return Array.from(commands.entries())
    .map(([pid, executable]) => {
      if (process.platform === 'linux') {
        try { executable = readlinkSync(`/proc/${pid}/exe`); } catch { executable = ''; }
      }
      return { pid, executable: executable || undefined, command: args.get(pid) || '', name: basename(executable) || commands.get(pid) || `PID ${pid}` };
    })
    .filter((entry) => entry.name && entry.pid);
}

export async function listProcesses() {
  return uniqueProcessNames(await listProcessEntries());
}

async function disallowedProcessEntries() {
  const processes = await listProcessEntries();
  const disallowed: ProcessEntry[] = [];
  for (let offset = 0; offset < processes.length; offset += 8) {
    const batch = processes.slice(offset, offset + 8);
    const allowed = await Promise.all(batch.map(isAllowedProcessEntry));
    batch.forEach((entry, index) => { if (!allowed[index]) disallowed.push(entry); });
  }
  return disallowed;
}

export async function disallowedProcesses() {
  return uniqueProcessNames(await disallowedProcessEntries());
}

let macUsbDataTypePromise: Promise<'SPUSBHostDataType' | 'SPUSBDataType'> | null = null;
let macHasThunderboltDataType = true;

async function macUsbDataType() {
  if (!macUsbDataTypePromise) {
    macUsbDataTypePromise = exec('/usr/sbin/system_profiler', ['-listDataTypes'], 10_000).then((available) => {
      const types = new Set(available.split(/\r?\n/).map(value => value.trim()));
      macHasThunderboltDataType = types.has('SPThunderboltDataType');
      if (types.has('SPUSBHostDataType')) return 'SPUSBHostDataType' as const;
      if (types.has('SPUSBDataType')) return 'SPUSBDataType' as const;
      throw new Error('当前 macOS 未提供 USB 外设信息');
    }).catch((error) => {
      macUsbDataTypePromise = null;
      throw error;
    });
  }
  return macUsbDataTypePromise;
}

export async function peripheralsFingerprint() {
  // Capability probes and heartbeat scans can overlap. One OS inventory must
  // count as one observation, never as two confirmations of a transient change.
  if (pendingPeripheralScan) return pendingPeripheralScan;
  const scan = scanPeripherals().then(({ fingerprint, observedAt: now, devices }) => {
    if (now < latestPeripheralAttemptAt) return stablePeripheralFingerprint;
    latestPeripheralAttemptAt = now;
    lastPeripheralObservation = { fingerprint, observedAt: now, sequence: ++peripheralObservationSequence, devices };
    if (!stablePeripheralFingerprint || fingerprint === stablePeripheralFingerprint) {
      stablePeripheralFingerprint = fingerprint;
      peripheralChange = null;
    } else if (peripheralChange?.fingerprint !== fingerprint) {
      peripheralChange = { fingerprint, firstSeenAt: now };
    } else if (now - peripheralChange.firstSeenAt >= (process.platform === 'win32' ? 3000 : 1000)) {
      stablePeripheralFingerprint = fingerprint;
      peripheralChange = null;
    }
    return stablePeripheralFingerprint;
  }).catch(error => {
    // A failed/partial scan is neither an empty device set nor a second vote.
    latestPeripheralAttemptAt = performance.now();
    lastPeripheralObservation = null;
    peripheralChange = null;
    throw error;
  });
  pendingPeripheralScan = scan;
  try { return await scan; }
  finally { if (pendingPeripheralScan === scan) pendingPeripheralScan = null; }
}

let pendingPeripheralScan: Promise<string> | null = null;
let stablePeripheralFingerprint = '';
let peripheralChange: { fingerprint: string; firstSeenAt: number } | null = null;
let peripheralObservationSequence = 0;
let latestPeripheralAttemptAt = -Infinity;
let lastPeripheralObservation: { fingerprint: string; observedAt: number; sequence: number; devices?: string[] } | null = null;
let confirmedWindowsBaseline: { fingerprint: string; devices: string[] } | undefined;

export function windowsUsbBaselineForFingerprint(fingerprint: string) {
  return confirmedWindowsBaseline?.fingerprint === fingerprint ? confirmedWindowsBaseline.devices : undefined;
}

export function confirmWindowsUsbFingerprint(fingerprint: string, observedAt: number) {
  if (observedAt < latestPeripheralAttemptAt ||
      observedAt === latestPeripheralAttemptAt && lastPeripheralObservation?.fingerprint !== fingerprint) return;
  if (observedAt !== latestPeripheralAttemptAt) {
    latestPeripheralAttemptAt = observedAt;
    lastPeripheralObservation = { fingerprint, observedAt, sequence: ++peripheralObservationSequence };
  }
  stablePeripheralFingerprint = fingerprint;
  peripheralChange = null;
}

// Used only by the guarded pre-login IPC. Never reset the monitoring state:
// a pending real change must settle before a new login can adopt its baseline.
export async function confirmPeripheralBaseline() {
  let previous: typeof lastPeripheralObservation = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    await peripheralsFingerprint();
    const observed = lastPeripheralObservation;
    if (observed && previous && observed.sequence !== previous.sequence
      && observed.fingerprint === previous.fingerprint && observed.observedAt - previous.observedAt >= 1000
      && !peripheralChange && stablePeripheralFingerprint === observed.fingerprint) {
      if (observed.devices) confirmedWindowsBaseline = { fingerprint: observed.fingerprint, devices: observed.devices };
      return observed.fingerprint;
    }
    previous = observed;
    if (attempt < 3) await new Promise<void>(resolve => setTimeout(resolve, 1100));
  }
  throw new Error('设备检测未稳定，请稍后重试');
}

function normalizedUsbDevices(output: string) {
  const rows = output.replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim()).map(parseCsvLine);
  const header = rows.shift() || [];
  const deviceColumn = header.indexOf('DeviceID'), presentColumn = header.indexOf('Present');
  const busColumn = header.indexOf('BusType'), hardwareColumn = header.indexOf('HardwareID');
  if ([deviceColumn, presentColumn, busColumn, hardwareColumn].some(column => column < 0)
    || !rows.length || rows.some(row => row.length !== header.length || !row[deviceColumn])) {
    throw new Error('未读取到有效的 USB 外设信息');
  }
  const devices = new Set<string>();
  for (const row of rows) {
    const id = row[deviceColumn].trim().toUpperCase();
    const present = row[presentColumn].trim().toLowerCase();
    if (!['true', 'false'].includes(present)) throw new Error('USB 外设状态无效');
    const bus = row[busColumn].trim().toUpperCase();
    const hardware = row[hardwareColumn].trim().toUpperCase();
    if (!['USB', 'OTHER', 'UNKNOWN'].includes(bus)) throw new Error('USB 总线信息无效');
    // The native collector uses DIGCF_PRESENT even on Windows 7, excluding
    // disconnected historical devices without WMI's missing Present property.
    // Physical USB parents persist when audio/video/HID child interfaces start
    // or stop. Display names, software endpoints and MI_xx children do not.
    // Windows 7 vendor USB 3 drivers may publish a different PnP enumerator.
    // Read bus/hardware metadata instead of treating every non-USB\\ ID as
    // a non-USB device. Software, HID and storage child nodes are not parents.
    const usb = /^USB\\/.test(id) || /^USB\\/.test(hardware) || bus === 'USB';
    if (usb && !/^[^\\]+\\[^\\]+\\.+$/.test(id)) throw new Error('USB 外设身份信息不完整');
    if (present === 'false' || !usb) continue;
    const identity = physicalUsbIdentity(id, bus, hardware);
    if (identity) devices.add(identity);
  }
  return [...devices].sort();
}

type HardwareEntry = Record<string, unknown>;

function hardwareValue(entry: HardwareEntry, keys: string[]) {
  for (const key of keys) {
    const value = entry[key];
    if (typeof value === 'string' || typeof value === 'number') {
      const normalized = String(value).trim().toLowerCase();
      if (normalized) return normalized;
    }
  }
  return '';
}

function hardwareHex(entry: HardwareEntry, keys: string[]) {
  const value = hardwareValue(entry, keys);
  // Old profiler versions append the vendor name or a changing USB address.
  // Retain the numeric vendor/product ID and physical port location only.
  return value.match(/0x([0-9a-f]+)/)?.[1].replace(/^0+(?=.)/, '') || value;
}

function normalizedMacDevices(output: string, usbType: string, requireThunderbolt = true) {
  let report: HardwareEntry;
  try { report = JSON.parse(output); }
  catch { throw new Error('USB 外设报告不完整，请重新检测'); }
  if (!report || typeof report !== 'object' || !Array.isArray(report[usbType]) || !report[usbType].length
    || requireThunderbolt && !Array.isArray(report.SPThunderboltDataType)
    || report.SPThunderboltDataType !== undefined && !Array.isArray(report.SPThunderboltDataType)) {
    throw new Error('USB 外设报告缺少硬件信息');
  }
  const devices = new Set<string>();
  const walk = (entries: unknown[], kind: 'usb' | 'thunderbolt', depth = 0) => {
    for (const value of entries) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('USB 外设报告格式无效');
      const entry = value as HardwareEntry;
      if (kind === 'usb') {
        const vendor = hardwareHex(entry, ['USBDeviceKeyVendorID', 'vendor_id']);
        const product = hardwareHex(entry, ['USBDeviceKeyProductID', 'product_id']);
        const location = hardwareHex(entry, ['USBKeyLocationID', 'location_id']);
        const reportedSerial = hardwareValue(entry, ['USBDeviceKeySerialNumber', 'serial_num']);
        const serial = reportedSerial === 'not provided' ? '' : reportedSerial;
        if (vendor || product) {
          if (!vendor || !product || (!location && !serial)) throw new Error('USB 外设身份信息不完整');
          devices.add(JSON.stringify(['usb', vendor, product, location, serial]));
        } else if (depth > 0 || !hardwareValue(entry, ['_name'])) {
          // Nested USB entries must describe devices. Do not silently remove a
          // partially reported device from the fingerprint during enumeration.
          throw new Error('USB 外设身份信息不完整');
        }
      } else if (depth > 0) {
        const uid = hardwareValue(entry, ['switch_uid_key', 'device_uid_key', 'uid']);
        if (!uid) throw new Error('Thunderbolt 外设身份信息不完整');
        devices.add(JSON.stringify(['thunderbolt', uid]));
      }
      if (entry._items !== undefined) {
        if (!Array.isArray(entry._items)) throw new Error('USB 外设报告格式无效');
        walk(entry._items, kind, depth + 1);
      }
    }
  };
  walk(report[usbType] as unknown[], 'usb');
  walk((report.SPThunderboltDataType || []) as unknown[], 'thunderbolt');
  return [...devices].sort();
}

async function scanPeripherals(): Promise<{ fingerprint: string; observedAt: number; devices?: string[] }> {
  if (process.platform === 'win32') {
    const { devices, observedAt } = await windowsUsbInventory();
    return { fingerprint: windowsUsbFingerprint(devices), observedAt, devices };
  }
  const usbType = await macUsbDataType();
  const result = await execResult('/usr/sbin/system_profiler', [usbType, ...(macHasThunderboltDataType ? ['SPThunderboltDataType'] : []), '-json'], 10000);
  if (result.code || /timed?\s*out|timeout|incomplete|failed|error/i.test(result.stderr)) throw new Error(result.error || 'USB 外设检测未完成');
  const identities = normalizedMacDevices(result.stdout, usbType, macHasThunderboltDataType);
  const hash = createHash('sha256').update(JSON.stringify(identities)).digest('hex');
  return { fingerprint: `${process.platform === 'darwin' ? 'mac-usb-v3' : 'usb-v6'}:${hash}`, observedAt: performance.now() };
}

let pendingWindowsUsbInventory: Promise<WindowsUsbInventorySample> | null = null;
export async function windowsUsbInventory() {
  if (pendingWindowsUsbInventory) return pendingWindowsUsbInventory;
  const scan = exec(windowsInventoryProbe(), ['peripherals']).then(output => ({
    devices: normalizedUsbDevices(output), observedAt: performance.now()
  }));
  pendingWindowsUsbInventory = scan;
  try { return await scan; }
  finally { if (pendingWindowsUsbInventory === scan) pendingWindowsUsbInventory = null; }
}

let hardwareSignals: Promise<string[]> | null = null;
export async function vmSignals() {
  // System manufacturer/model cannot change without restarting the computer.
  // Share successful identity reads; failures remain retryable after repair.
  if (!hardwareSignals) hardwareSignals = scanVmSignals().catch(error => { hardwareSignals = null; throw error; });
  return [...await hardwareSignals];
}

async function scanVmSignals() {
  const output =
    process.platform === 'win32'
      ? await exec(windowsInventoryProbe(), ['hardware'])
      : await exec('/usr/sbin/system_profiler', ['SPHardwareDataType', '-json'], 10_000);
  if (!output.trim()) throw new Error('未读取到设备信息');
  let identities: string[];
  if (process.platform === 'win32') {
    const rows = output.replace(/^\uFEFF/, '').trim().split(/\r?\n/).map(parseCsvLine);
    if (rows.length !== 2 || rows[0].join(',') !== 'Manufacturer,Model' || rows[1].length !== 2 || !rows[1].some(Boolean)) {
      throw new Error('设备型号信息不完整');
    }
    identities = rows[1];
  } else {
    // Structured keys avoid relying on the user's display language or text
    // formatting. Serial numbers and UUIDs remain outside the VM decision.
    let hardware: unknown;
    try { hardware = JSON.parse(output)?.SPHardwareDataType; }
    catch { throw new Error('设备型号报告无效，请重新检测'); }
    if (!Array.isArray(hardware) || !hardware.length) throw new Error('设备型号报告不完整，请重新检测');
    identities = hardware.flatMap(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('设备型号报告无效，请重新检测');
      return ['machine_name', 'machine_model', 'manufacturer', 'model_name', 'model_identifier'].flatMap(key => {
        const value = (entry as Record<string, unknown>)[key];
        return typeof value === 'string' && value.trim() ? [value.trim()] : [];
      });
    });
    if (!identities.length) throw new Error('设备型号信息不完整，请重新检测');
  }
  const lower = normalized(identities.join(' '));
  const signals = ['vmware', 'virtualbox', 'innotek', 'parallels', 'qemu', 'hyper-v', 'kvm', 'xen', 'bhyve', 'bochs']
    .filter(needle => ['kvm', 'xen'].includes(needle) ? new RegExp(`\\b${needle}\\b`).test(lower) : lower.includes(needle));
  if (/microsoft/.test(lower) && /virtual machine/.test(lower)) signals.push('hyper-v');
  return [...new Set(signals)];
}

export async function activeWindowTitle() {
  if (process.platform === 'win32') {
    const output = await exec(windowsInventoryProbe(), ['window']);
    let value: { title?: unknown };
    try { value = JSON.parse(output); } catch { throw new Error('活动窗口检测报告无效'); }
    if (!value || typeof value.title !== 'string') throw new Error('活动窗口检测报告无效');
    return value.title.trim();
  }
  const script = 'tell application "System Events" to get name of first application process whose frontmost is true';
  return (await exec('/usr/bin/osascript', ['-e', script], 3000)).trim();
}

export async function elevationStatus(): Promise<ElevationStatus> {
  if (process.platform === 'win32') {
    return readClientWindowsElevation(windowsTokenProbe());
  }
  const elevated = typeof process.getuid === 'function' && process.getuid() === 0 || userInfo().uid === 0;
  return elevated ? 'elevated' : 'standard';
}

export async function isElevated() {
  return await elevationStatus() === 'elevated';
}

let pendingCapabilities: Promise<Awaited<ReturnType<typeof readSecurityCapabilities>>> | null = null;
export async function securityCapabilities() {
  if (pendingCapabilities) return pendingCapabilities;
  const pending = readSecurityCapabilities();
  pendingCapabilities = pending;
  try { return await pending; }
  finally { if (pendingCapabilities === pending) pendingCapabilities = null; }
}

async function readSecurityCapabilities() {
  const [elevation, processes, fingerprint, vm, activeWindow] = await Promise.all([
    elevationStatus(),
    listProcessEntries().then(() => ({ ok: true, message: '' })).catch(error => {
      writeStartupDiagnostic(app, 'process-scan-failed', String(error));
      return { ok: false, message: '进程列表读取失败，请重试；已授权时请检查系统检测组件或安全软件拦截。' };
    }),
    peripheralsFingerprint().then(value => ({ ok: true, message: '', value })).catch(error => {
      writeStartupDiagnostic(app, 'peripheral-scan-failed', String(error));
      return { ok: false, message: '外设信息读取失败，请重新检测，并检查安全软件是否隔离了检测组件。', value: undefined };
    }),
    vmSignals().then(value => ({ ok: true, message: '', value })).catch(error => {
      writeStartupDiagnostic(app, 'vm-scan-failed', String(error));
      return { ok: false, message: '设备型号读取失败，请重新检测，并检查客户端检测组件。', value: undefined };
    }),
    activeWindowTitle().then(() => ({ ok: true, message: '' })).catch(error => {
      writeStartupDiagnostic(app, 'window-scan-failed', String(error));
      return { ok: false, message: process.platform === 'darwin'
        ? '活动窗口读取失败，请检查辅助功能，以及“隐私与安全性 > 自动化”中允许客户端控制 System Events。'
        : '活动窗口读取失败，请重新检测，并检查客户端检测组件。' };
    })
  ]);

  return {
    platform: process.platform,
    elevated: elevation === 'elevated',
    elevationStatus: elevation,
    processScan: processes.ok,
    processScanMessage: processes.message,
    networkScan: ['ready', 'limited'].includes(getNetworkDomainStatus().state),
    networkDomainStatus: getNetworkDomainStatus(),
    hardwareScan: fingerprint.ok,
    hardwareScanMessage: fingerprint.message,
    peripheralsFingerprint: fingerprint.value,
    vmScan: vm.ok,
    vmScanMessage: vm.message,
    vmSignals: vm.value,
    activeWindow: activeWindow.ok,
    activeWindowMessage: activeWindow.message
  };
}

export async function peripheralSnapshot() {
  try {
    return { peripheralsFingerprint: await peripheralsFingerprint(), peripheralScanOk: true };
  } catch (error) {
    writeStartupDiagnostic(app, 'peripheral-scan-failed', String(error));
    return { peripheralScanOk: false };
  }
}

export async function securitySnapshot(allowedHosts: string[], includePeripherals = true) {
  const [processes, remotes, fingerprint, vm, activeWindow] = await Promise.allSettled([
    disallowedProcesses(),
    Promise.resolve().then(() => networkRemotes(allowedHosts)),
    includePeripherals ? peripheralSnapshot() : undefined,
    vmSignals(),
    activeWindowTitle()
  ]);
  // A failed process/window probe must not discard a valid USB observation.
  // Unknown observations stay absent; they never become healthy empty lists.
  const value = <T>(result: PromiseSettledResult<T>) => result.status === 'fulfilled' ? result.value : undefined;
  return {
    activeWindow: value(activeWindow),
    disallowedProcesses: value(processes),
    networkRemotes: value(remotes),
    networkDomainStatus: getNetworkDomainStatus(),
    allowedNetworkRemotes: allowedHosts,
    ...value(fingerprint),
    vmSignals: value(vm)
  };
}
