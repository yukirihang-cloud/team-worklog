import type { IncomingMessage, Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Person } from '../src/model';
import { activeRecord, closeSegment, db, recordDetail, transaction } from './store';

export const clientIdPattern = /^[a-f0-9-]{36}$/i;
const pulseMs = 4000;
const expiresMs = pulseMs * 4;

export function trackTimer(id: number, clientId: string | undefined, timestamp: number) {
  if (clientId) db.prepare('INSERT OR REPLACE INTO timer_presence VALUES (?,?,?)').run(id, clientId, timestamp);
}

function checkpoint(userId: number, clientId: string) {
  db.prepare(`UPDATE timer_presence SET checkpoint_ms=? WHERE client_id=? AND record_id IN
    (SELECT id FROM records WHERE user_id=? AND end_ms IS NULL AND mode='time')`).run(Date.now(), clientId, userId);
}

function pauseStored(id: number, clientId: string, graceful: boolean) {
  transaction(() => {
    const lease = db.prepare('SELECT checkpoint_ms FROM timer_presence WHERE record_id=? AND client_id=?').get(id, clientId);
    if (!lease) return;
    const record = recordDetail(id);
    const segment = record.segments.at(-1);
    if (!segment || segment.end_ms !== null) return;
    const now = Date.now();
    const lastSeen = Number(lease.checkpoint_ms);
    const end = Math.min(now, Math.max(segment.start_ms + 1, graceful ? now : lastSeen));
    if (end > segment.start_ms) closeSegment(record, end, true);
  });
}

export function disconnectTimer(userId: number, clientId: string, graceful: boolean) {
  const lease = db.prepare(`SELECT p.record_id FROM timer_presence p JOIN records r ON r.id=p.record_id
    WHERE r.user_id=? AND p.client_id=?`).get(userId, clientId);
  if (lease) pauseStored(Number(lease.record_id), clientId, graceful);
}

export function recoverTimers(startup = false) {
  const cutoff = startup ? Date.now() : Date.now() - expiresMs;
  const leases = db.prepare('SELECT record_id,client_id FROM timer_presence WHERE checkpoint_ms<=?').all(cutoff);
  for (const lease of leases) pauseStored(Number(lease.record_id), String(lease.client_id), false);
}

interface ClientConnection { socket: WebSocket; person: Person; clientId: string; request: IncomingMessage; alive: boolean }

export function installPresence(server: Server, secure: boolean, authenticate: (cookie?: string) => Person | undefined) {
  const websocket = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const clients = new Map<string, ClientConnection>();
  const logFailure = (error: unknown) => console.error('无法保存退出时的计时进度', error);

  server.on('upgrade', (request, socket, head) => {
    if (!request.url?.startsWith('/api/timer/presence?') ||
        request.headers.origin !== (secure ? 'https://' : 'http://') + request.headers.host) {
      socket.destroy();
      return;
    }
    const person = authenticate(request.headers.cookie);
    const clientId = new URL(request.url, 'http://worklog.local').searchParams.get('client') ?? '';
    if (!person || !clientIdPattern.test(clientId)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    websocket.handleUpgrade(request, socket, head, connection => {
      const key = person.id + ':' + clientId;
      const previous = clients.get(key);
      clients.set(key, { socket: connection, person, clientId, request, alive: true });
      previous?.socket.terminate();

      try {
        transaction(() => {
          const running = activeRecord(person.id);
          if (running && !db.prepare('SELECT 1 FROM timer_presence WHERE record_id=?').get(running.id)) {
            trackTimer(running.id, clientId, Date.now());
          }
          checkpoint(person.id, clientId);
        });
      } catch (error) { logFailure(error); }

      connection.on('pong', () => {
        const state = clients.get(key);
        if (state?.socket !== connection) return;
        state.alive = true;
        try { checkpoint(person.id, clientId); }
        catch (error) { logFailure(error); }
      });
      connection.on('error', () => connection.terminate());
      connection.on('close', code => {
        if (clients.get(key)?.socket !== connection) return;
        clients.delete(key);
        const graceful = code === 1000 || code === 1001;
        const save = () => {
          if (clients.has(key)) return;
          try { disconnectTimer(person.id, clientId, graceful); }
          catch (error) { logFailure(error); }
        };
        if (graceful) save();
        else setTimeout(save, 2200).unref();
      });
    });
  });

  const monitor = setInterval(() => {
    for (const client of clients.values()) {
      if (!client.alive || !authenticate(client.request.headers.cookie)) {
        client.socket.terminate();
        continue;
      }
      client.alive = false;
      client.socket.ping();
    }
    try { recoverTimers(); }
    catch (error) { logFailure(error); }
  }, pulseMs);
  monitor.unref();
  server.on('close', () => {
    clearInterval(monitor);
    for (const client of clients.values()) client.socket.terminate();
    websocket.close();
  });
}
