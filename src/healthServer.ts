import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface HealthStatus {
  readonly ready: boolean;
  readonly activeGuilds: number;
}

export interface HealthServerHandle {
  readonly port: number;
  readonly close: () => Promise<void>;
}

export function startHealthServer(
  port: number,
  getStatus: () => HealthStatus,
): Promise<HealthServerHandle> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0];
      if (urlPath !== '/' && urlPath !== '/health') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }
      const status = getStatus();
      const body = JSON.stringify({
        status: 'ok',
        ready: status.ready,
        activeGuilds: status.activeGuilds,
        uptimeSec: Math.floor(process.uptime()),
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    });

    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.removeListener('error', reject);
      const address = server.address() as AddressInfo;
      resolve({
        port: address.port,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}
