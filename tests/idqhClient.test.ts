import { describe, expect, it, vi } from 'vitest';
import { IdqhClient } from '../src/suite/idqhClient.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('IdqhClient', () => {
  it('calls grant-pro, handles 404 not_linked, issues vouchers, fetches referral & acks XP events', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ ok: true, accountId: 'acc-1' }))
      .mockResolvedValueOnce(jsonResponse({ ok: false, error: 'Account not found' }, 404))
      .mockResolvedValueOnce(jsonResponse({ ok: true, licenseKey: 'KEY-123', exp: 999, plan: 'PRO_3D' }))
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          accountId: 'acc-1',
          discordUserId: '123456789012345678',
          code: 'REF-ABC123',
          shareUrl: 'https://example.test/?ref=REF-ABC123',
          qualifiedCount: 1,
          nextMilestone: 5,
          progressInCycle: 1,
          rewardsGranted: 0,
          rewardDaysPerMilestone: 7,
          discounts: { PRO_7D: 1000 },
          xpRewards: { PRO_7D: 1000 },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true, events: [{ eventId: 'order:IDQH123456' }] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, removed: 1 }));

    const client = new IdqhClient({
      baseUrl: 'https://worker.test/',
      adminApiKey: 'secret-key',
      fetchFn: fetchMock,
    });

    expect(await client.grantProByDiscord('123456789012345678', 3, 'PRO_3D')).toEqual({
      status: 'granted',
      accountId: 'acc-1',
    });
    expect(await client.grantProByDiscord('999999999999999999', 3, 'PRO_3D')).toEqual({
      status: 'not_linked',
    });
    expect(await client.issueVoucherKey(3, 'PRO_3D')).toEqual({
      licenseKey: 'KEY-123',
      exp: 999,
      plan: 'PRO_3D',
    });
    expect((await client.getOrCreateReferralByDiscord('123456789012345678', 'An')).code).toBe(
      'REF-ABC123',
    );
    expect(await client.fetchPendingXpEvents()).toHaveLength(1);
    expect(await client.ackXpEvents(['order:IDQH123456'])).toBe(1);
    expect(await client.ackXpEvents([])).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('throws clear errors on non-2xx worker failures', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ ok: false, error: 'boom' }, 500));
    const client = new IdqhClient({
      baseUrl: 'https://worker.test',
      adminApiKey: 'secret',
      fetchFn: fetchMock,
    });
    await expect(client.grantProByDiscord('123', 3, 'PRO_3D')).rejects.toThrow(/grant-pro failed/);
    await expect(client.issueVoucherKey(3, 'PRO_3D')).rejects.toThrow(/issue failed/);
    await expect(client.getOrCreateReferralByDiscord('123', 'An')).rejects.toThrow(/referral failed/);
    await expect(client.fetchPendingXpEvents()).rejects.toThrow(/xp-events failed/);
    await expect(client.ackXpEvents(['e1'])).rejects.toThrow(/xp-events\/ack failed/);
  });
});
