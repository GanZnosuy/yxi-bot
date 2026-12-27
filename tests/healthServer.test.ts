import { describe, expect, it } from 'vitest';
import { startHealthServer } from '../src/healthServer.js';

describe('startHealthServer', () => {
  it('serves /health and / with JSON, handles HEAD, 404, and 405', async () => {
    const srv = await startHealthServer(0, () => ({ ready: true, activeGuilds: 1 }));
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      const h = await fetch(`${base}/health`);
      expect(h.status).toBe(200);
      expect((await h.json()).ready).toBe(true);

      expect((await fetch(`${base}/`)).status).toBe(200);
      expect((await fetch(`${base}/health`, { method: 'HEAD' })).status).toBe(200);
      expect((await fetch(`${base}/missing`)).status).toBe(404);
      expect((await fetch(`${base}/health`, { method: 'POST' })).status).toBe(405);
    } finally {
      await srv.close();
    }
  });
});
