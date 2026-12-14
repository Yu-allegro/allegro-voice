import type {
  AllegroVoiceBridge,
  BackendConnection,
  CatalogData,
  DataSourceMode,
  ExportFormat,
  GroupCacheStatus,
  GroupPrepareJobStatus,
  PreparedEntry,
} from './types';

export function getDesktopBridge(): AllegroVoiceBridge | undefined {
  return window.allegroVoice ?? window.sekaiVoice;
}

export class BackendClient {
  private conn: BackendConnection | null = null;

  resetConnection(): void {
    this.conn = null;
  }

  async ensureConnection(): Promise<BackendConnection> {
    if (this.conn) return this.conn;
    const bridge = getDesktopBridge();
    if (!bridge) throw new Error('桌面应用通信通道未就绪');
    const conn = await bridge.getBackendConnection();
    if (!conn?.baseUrl || !conn.token) throw new Error('本地资源服务尚未启动');
    this.conn = conn;
    return conn;
  }

  resolveAssetUrl(relOrFullUrl: string | null): string | null {
    if (!relOrFullUrl) return null;
    if (/^https?:\/\//i.test(relOrFullUrl) || !this.conn) return relOrFullUrl;
    return `${this.conn.baseUrl}${relOrFullUrl.startsWith('/') ? '' : '/'}${relOrFullUrl}`;
  }

  private async req<T>(path: string, init?: RequestInit): Promise<T> {
    const conn = await this.ensureConnection();
    const res = await fetch(`${conn.baseUrl}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', 'X-AllegroVoice-Token': conn.token, ...(init?.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || `服务请求失败（状态码 ${res.status}）`);
    return data as T;
  }

  private post<T>(path: string, body: unknown = {}): Promise<T> {
    return this.req<T>(path, { method: 'POST', body: JSON.stringify(body) });
  }

  getCatalog = (): Promise<CatalogData> => this.req('/api/catalog');
  checkVoices = (force = false): Promise<{ count: number }> => this.post('/api/check-voices', { force });
  sync = (mode: DataSourceMode, localServerDir?: string, useCache = false): Promise<CatalogData> =>
    this.post('/api/sync', { mode, localServerDir, useCache });

  async prepareEntry(entryId: number, costumeBundle?: string): Promise<PreparedEntry> {
    const res = await this.post<{ ok: true } & PreparedEntry>('/api/prepare-entry', { entryId, costumeBundle });
    return {
      ...res,
      modelUrl: this.resolveAssetUrl(res.modelUrl) || res.modelUrl,
      motionUrl: this.resolveAssetUrl(res.motionUrl),
      expressionUrl: this.resolveAssetUrl(res.expressionUrl),
      voiceUrl: this.resolveAssetUrl(res.voiceUrl) || res.voiceUrl,
      bgUrl: this.resolveAssetUrl(res.bgUrl),
    };
  }

  startExport = (params: {
    width: number; height: number; fps: number; format: ExportFormat;
    audioPath: string; outputPath: string; durationSec: number;
    vflip: boolean; hardware: boolean; encoded: boolean;
  }): Promise<{ jobId: string; encoder: string; outputPath: string }> => this.post('/api/export/start', params);

  async sendExportFrames(jobId: string, bytes: Uint8Array, frames?: number): Promise<void> {
    const conn = await this.ensureConnection();
    const res = await fetch(`${conn.baseUrl}/api/export/frames/${jobId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(frames ? { 'X-Frame-Count': String(frames) } : {}),
        'X-AllegroVoice-Token': conn.token,
      },
      body: bytes as Uint8Array<ArrayBuffer>,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `写入视频帧失败（状态码 ${res.status}）`);
    }
  }

  finishExport = (jobId: string) => this.post<{ ok: true; outputPath: string; bytes: number; frames: number; elapsedSec: number }>(`/api/export/finish/${jobId}`);
  cancelExport = (jobId: string) => this.post<{ ok: true }>(`/api/export/cancel/${jobId}`);
  exportGroupText = (groupKey: string, outputDir: string) => this.post<{ txtPath: string; jsonPath: string }>('/api/export/group-text', { groupKey, outputDir });
  getGroupCacheStatus = (groupKey: string) => this.req<GroupCacheStatus>(`/api/group-cache-status?groupKey=${encodeURIComponent(groupKey)}`);
  startPrepareGroup = (groupKey: string) => this.post<GroupPrepareJobStatus>('/api/prepare-group/start', { groupKey });
  getPrepareGroupStatus = (jobId: string) => this.req<GroupPrepareJobStatus>(`/api/prepare-group/status?jobId=${encodeURIComponent(jobId)}`);
  cancelPrepareGroup = (jobId?: string) => this.post<{ ok: true }>('/api/prepare-group/cancel', jobId ? { jobId } : {});
}

export const backend = new BackendClient();
