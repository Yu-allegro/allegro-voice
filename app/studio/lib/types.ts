export type AssetSource = 'auto' | 'official' | 'moesekai';
export type MasterSource = 'moesekai' | 'github' | 'haruki' | 'kotori';
export type DataSourceMode = 'public' | 'local';
export type BackgroundPreset = 'archive' | 'home' | 'transparent' | 'green' | 'blue' | 'custom';
export type ExportFormat = 'mp4' | 'webm_alpha' | 'mov_alpha';

export interface AppInfo {
  mirrorUrl: string;
  masterSources: { id: MasterSource; url: string }[];
  platform: 'tauri';
  softwareRendering: boolean;
  shellVersion: string;
  defaultOutputDir: string;
  cacheDir: string;
}

export interface AppConfig {
  manualMaster: boolean;
  masterSource: MasterSource;
  assetSource: AssetSource;
  localServerDir: string;
  ffmpegPath: string;
  outputDir: string;
}

export interface SourceStatus {
  versionSource?: MasterSource | null;
  mode: DataSourceMode;
  ready: boolean;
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

export interface CostumeItem { id: number; bundleName: string; assetName: string; label: string; unit: string; }

export interface CatalogData {
  status: SourceStatus;
  birthdayGroups: VoiceGroup[];
  otherGroups: VoiceGroup[];
  costumesByChar: Record<string, CostumeItem[]>;
}

export interface LipSyncData { fps: number; durationSec: number; rms: number[]; }

export interface PreparedEntry {
  audioMs?: number;
  entry: VoiceEntry;
  modelBundle: string;
  modelUrl: string;
  motionUrl: string | null;
  motionWarning?: string | null;
  expressionUrl: string | null;
  voiceUrl: string;
  voicePath: string;
  lipSync: LipSyncData;
  bgUrl: string | null;
}
