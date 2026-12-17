import { timeoutSignal } from './timeout';

export class ApiError extends Error {
  constructor(public status: number, text: string) { super(text); }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch('/api' + path, {
      ...init, cache: 'no-store', signal: init?.signal ?? timeoutSignal(20000),
      headers: init?.body instanceof FormData ? init.headers : { 'Content-Type': 'application/json', ...init?.headers },
    });
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    window.dispatchEvent(new CustomEvent('worklog:connection', { detail: false }));
    throw new ApiError(0, '暂时无法连接汇总主机，请检查网络后刷新记录');
  }
  window.dispatchEvent(new CustomEvent('worklog:connection', { detail: true }));
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    if (response.status === 401 && !['/login', '/me'].includes(path)) window.dispatchEvent(new Event('worklog:logout'));
    throw new ApiError(response.status, payload.error || '操作失败，请稍后重试');
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function json(method: string, data?: unknown): RequestInit {
  return { method, body: data === undefined ? undefined : JSON.stringify(data) };
}

export function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

export const timerClientId = requestId();

export function message(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请稍后重试';
}
