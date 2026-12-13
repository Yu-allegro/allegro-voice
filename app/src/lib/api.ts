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
    if (!bridge) {
      throw new Error('桌面应用通信通道未就绪');
    }
    const conn = await bridge.getBackendConnection();
    if (!conn || !conn.baseUrl || !conn.token) {
      throw new Error('本地资源服务尚未启动');
    }
    this.conn = conn;
    return conn;
  }

  resolveAssetUrl(relOrFullUrl: string | null): string | null {
    if (!relOrFullUrl) return null;
    if (/^https?:\/\//i.test(relOrFullUrl)) return relOrFullUrl;
    if (!this.conn) return relOrFullUrl;
    return `${this.conn.baseUrl}${relOrFullUrl.startsWith('/') ? '' : '/'}${relOrFullUrl}`;
  }

  private async jsonReq<T>(path: string, init?: RequestInit): Promise<T> {
    const conn = await this.ensureConnection();
    const res = await fetch(`${conn.baseUrl}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'X-AllegroVoice-Token': conn.token,
        ...(init?.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `服务请求失败（状态码 ${res.status}）`);
    }
    return data as T;
  }

  getCatalog(): Promise<CatalogData> {
    return this.jsonReq('/api/catalog');
  }

  checkVoices(force = false): Promise<{ count: number }> {
    return this.jsonReq('/api/check-voices', { method: 'POST', body: JSON.stringify({ force }) });
  }

  sync(mode: DataSourceMode, localServerDir?: string, useCache = false): Promise<CatalogData> {
    return this.jsonReq('/api/sync', {
      method: 'POST',
      body: JSON.stringify({ mode, localServerDir, useCache }),
    });
  }

  async prepareEntry(entryId: number, costumeBundle?: string): Promise<PreparedEntry> {
    const res = await this.jsonReq<{ ok: true } & PreparedEntry>('/api/prepare-entry', {
      method: 'POST',
      body: JSON.stringify({ entryId, costumeBundle }),
    });
    return {
      ...res,
      modelUrl: this.resolveAssetUrl(res.modelUrl) || res.modelUrl,
      motionUrl: this.resolveAssetUrl(res.motionUrl),
      expressionUrl: this.resolveAssetUrl(res.expressionUrl),
      voiceUrl: this.resolveAssetUrl(res.voiceUrl) || res.voiceUrl,
      bgUrl: this.resolveAssetUrl(res.bgUrl),
    };
  }

  startExport(params: {
    width: number;
    height: number;
    fps: number;
    format: ExportFormat;
    audioPath: string;
    outputPath: string;
    durationSec: number;
    vflip: boolean;
    hardware: boolean;
    encoded: boolean;
  }): Promise<{ jobId: string; encoder: string; outputPath: string }> {
    return this.jsonReq('/api/export/start', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  }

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

  finishExport(jobId: string): Promise<{ ok: true; outputPath: string; bytes: number; frames: number; elapsedSec: number }> {
    return this.jsonReq(`/api/export/finish/${jobId}`, { method: 'POST', body: '{}' });
  }

  cancelExport(jobId: string): Promise<{ ok: true }> {
    return this.jsonReq(`/api/export/cancel/${jobId}`, { method: 'POST', body: '{}' });
  }

  exportGroupText(groupKey: string, outputDir: string): Promise<{ txtPath: string; jsonPath: string }> {
    return this.jsonReq('/api/export/group-text', {
      method: 'POST',
      body: JSON.stringify({ groupKey, outputDir }),
    });
  }

  getGroupCacheStatus(groupKey: string): Promise<GroupCacheStatus> {
    return this.jsonReq(`/api/group-cache-status?groupKey=${encodeURIComponent(groupKey)}`);
  }

  startPrepareGroup(groupKey: string): Promise<GroupPrepareJobStatus> {
    return this.jsonReq('/api/prepare-group/start', {
      method: 'POST',
      body: JSON.stringify({ groupKey }),
    });
  }

  getPrepareGroupStatus(jobId: string): Promise<GroupPrepareJobStatus> {
    return this.jsonReq(`/api/prepare-group/status?jobId=${encodeURIComponent(jobId)}`);
  }

  cancelPrepareGroup(jobId?: string): Promise<{ ok: true }> {
    return this.jsonReq('/api/prepare-group/cancel', {
      method: 'POST',
      body: JSON.stringify(jobId ? { jobId } : {}),
    });
  }
}

export const backend = new BackendClient();
