export type DataSourceMode = 'public' | 'local';

export type BackgroundPreset = 'archive' | 'home' | 'transparent' | 'green' | 'blue' | 'custom';

export type ExportFormat = 'mp4' | 'webm_alpha' | 'mov_alpha';

export type ExportResolution = '1080p' | '1440p' | '4k' | 'portrait' | 'birthday';

export interface BackendConnection {
  baseUrl: string;
  token: string;
  pid: number;
}

export interface AppInfo {
  platform: 'electron';
  shellVersion: string;
  webVersion: string;
  otaActive: boolean;
  defaultOutputDir: string;
  cacheDir: string;
}

export interface AppConfig {
  serverUrl: string;
  username: string;
  password: string;
  updateManifestUrl: string;
  localServerDir: string;
  ffmpegPath: string;
  outputDir: string;
}

export interface SourceStatus {
  mode: DataSourceMode;
  ready: boolean;
  acceptsEncodedVideo?: boolean;
  needsResourceSync?: boolean;
  dataVersion: string;
  assetVersion: string;
  appVersion: string;
  hasLocalServer: boolean;
  localServerDir: string;
  bundleCount: number;
  ffmpegAvailable?: boolean;
  ffmpegPath?: string;
}

export interface VoiceEntry {
  id: number;
  characterId: number;
  characterName: string;
  unit: string;
  unitLabel: string;
  speakerLabel: string;
  accentColor: string;
  serif: string;
  voice: string;
  motion: string;
  expression: string;
  assetbundleName: string;
  publishedAt: number;
  closedAt: number;
  specialSeasonId: number;
  modelBundleName: string;
  motionBundleName: string;
  motionBundleFallbacks?: string[];
  voiceBundleName: string;
}

export interface VoiceGroup {
  key: string;
  title: string;
  year: number;
  targetCharacterId: number;
  accentColor: string;
  isBirthday: boolean;
  publishedAt: number;
  closedAt: number;
  entries: VoiceEntry[];
}

export interface CostumeItem {
  id: number;
  bundleName: string;
  assetName: string;
  label: string;
  unit: string;
}

export interface CatalogData {
  status: SourceStatus;
  birthdayGroups: VoiceGroup[];
  otherGroups: VoiceGroup[];
  costumesByChar: Record<string, CostumeItem[]>;
}

export interface LipSyncData {
  fps: number;
  durationSec: number;
  rms: number[];
}

export interface GroupCacheStatus {
  groupKey: string;
  total: number;
  cachedCount: number;
  cachedEntryIds: number[];
}

export interface GroupPrepareJobStatus {
  jobId: string;
  groupKey: string;
  status: 'running' | 'done' | 'cancelled' | 'error';
  stage: 'downloading' | 'unpacking' | 'done' | 'cancelled' | 'error';
  total: number;
  completed: number;
  failed: number;
  bundlesTotal: number;
  bundlesDone: number;
  currentLabel: string;
  cachedEntryIds: number[];
  errors: string[];
}

export interface PreparedEntry {
  entry: VoiceEntry;
  modelBundle: string;
  modelUrl: string;
  motionUrl: string | null;
  expressionUrl: string | null;
  voiceUrl: string;
  voicePath: string;
  lipSync: LipSyncData;
  bgUrl: string | null;
}

export interface UpdateManifest {
  webVersion: string;
  webBundleUrl: string;
  webSha256?: string;
  webSize?: number;
  releasedAt?: string;
  changelog?: string[];
  shells?: {
    win?: {
      version: string;
      url: string;
      sha256?: string;
      size?: number;
    };
  };
}

export interface UpdateCheckResult {
  ok: boolean;
  source?: 'github' | 'custom';
  manifest?: UpdateManifest;
  hasWebUpdate?: boolean;
  hasShellUpdate?: boolean;
  latestVersion?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  error?: string;
}

export interface AllegroVoiceBridge {
  getBackendConnection: () => Promise<BackendConnection | null>;
  restartBackend: () => Promise<{ ok: boolean; conn?: BackendConnection; error?: string }>;
  getAppInfo: () => Promise<AppInfo>;
  loadConfig: () => Promise<AppConfig>;
  saveConfig: (cfg: AppConfig) => Promise<{ ok: boolean }>;
  importServerJson: () => Promise<{ ok: boolean; canceled?: boolean; serverUrl?: string; username?: string; password?: string; error?: string }>;
  pickImage: () => Promise<{ ok: boolean; canceled?: boolean; path?: string; dataUrl?: string }>;
  pickDir: (title?: string) => Promise<{ ok: boolean; canceled?: boolean; path?: string }>;
  pickExecutable: (title?: string) => Promise<{ ok: boolean; canceled?: boolean; path?: string }>;
  openPath: (targetPath: string) => Promise<{ ok: boolean; error?: string } | void>;
  openExternal: (targetUrl: string) => Promise<{ ok: boolean; error?: string }>;
  checkUpdate: (cfg: AppConfig) => Promise<UpdateCheckResult>;
  applyWebUpdate: (cfg: AppConfig, manifest: UpdateManifest) => Promise<{ ok: boolean; version?: string; error?: string }>;
  downloadShellUpdate: (cfg: AppConfig, manifest: UpdateManifest) => Promise<{ ok: boolean; filePath?: string; error?: string }>;
  resetOta: () => Promise<{ ok: boolean }>;
  reloadApp: () => Promise<void>;
}

export type SekaiVoiceBridge = AllegroVoiceBridge;

declare global {
  interface Window {
    allegroVoice?: AllegroVoiceBridge;
    sekaiVoice?: AllegroVoiceBridge;
  }
}
