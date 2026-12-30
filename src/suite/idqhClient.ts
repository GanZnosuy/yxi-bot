export type GrantProResult =
  | { readonly status: 'granted'; readonly accountId: string }
  | { readonly status: 'not_linked' };

export interface IssuedVoucher {
  readonly licenseKey: string;
  readonly exp: number;
  readonly plan: string;
}

export interface ReferralProfileResult {
  readonly accountId: string;
  readonly discordUserId: string;
  readonly code: string;
  readonly shareUrl: string;
  readonly qualifiedCount: number;
  readonly nextMilestone: number;
  readonly progressInCycle: number;
  readonly rewardsGranted: number;
  readonly rewardDaysPerMilestone: number;
  readonly discounts: Readonly<Record<string, number>>;
  readonly xpRewards: Readonly<Record<string, number>>;
}

export interface PendingXpEvent {
  readonly eventId: string;
  readonly orderCode: string;
  readonly plan: string;
  readonly xp: number;
  readonly referrerAccountId: string;
  readonly referrerDiscordId: string;
  readonly buyerName: string;
  readonly discountAmount: number;
  readonly createdAt: string;
}

export interface IdqhClientOptions {
  readonly baseUrl: string;
  readonly adminApiKey: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

export class IdqhClient {
  private readonly baseUrl: string;
  private readonly adminApiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: IdqhClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.adminApiKey = opts.adminApiKey;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  private async requestJson<T>(
    path: string,
    init: { readonly method: 'GET' | 'POST'; readonly body?: unknown },
  ): Promise<{ readonly status: number; readonly data: T }> {
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${this.adminApiKey}`,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let data: unknown = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = {};
    }
    return { status: res.status, data: data as T };
  }

  async grantProByDiscord(
    discordUserId: string,
    days: number,
    plan: string,
  ): Promise<GrantProResult> {
    const { status, data } = await this.requestJson<{
      readonly ok?: boolean;
      readonly accountId?: string;
      readonly error?: string;
    }>('/admin/grant-pro', {
      method: 'POST',
      body: { discordUserId, days, plan },
    });
    if (status === 404) {
      return { status: 'not_linked' };
    }
    if (status < 200 || status >= 300 || !data.ok || !data.accountId) {
      throw new Error(`IDQH grant-pro failed (${status}): ${data.error ?? 'unknown error'}`);
    }
    return { status: 'granted', accountId: data.accountId };
  }

  async issueVoucherKey(days: number, plan: string): Promise<IssuedVoucher> {
    const { status, data } = await this.requestJson<{
      readonly ok?: boolean;
      readonly licenseKey?: string;
      readonly exp?: number;
      readonly plan?: string;
      readonly error?: string;
    }>('/admin/issue', {
      method: 'POST',
      body: { hwid: 'ANY', days, plan, count: 1 },
    });
    if (status < 200 || status >= 300 || !data.ok || !data.licenseKey) {
      throw new Error(`IDQH issue failed (${status}): ${data.error ?? 'unknown error'}`);
    }
    return {
      licenseKey: data.licenseKey,
      exp: Number(data.exp ?? 0),
      plan: data.plan ?? plan,
    };
  }

  async getOrCreateReferralByDiscord(
    discordUserId: string,
    displayName: string,
  ): Promise<ReferralProfileResult> {
    const { status, data } = await this.requestJson<
      ReferralProfileResult & { readonly ok?: boolean; readonly error?: string }
    >('/admin/referral/by-discord', {
      method: 'POST',
      body: { discordUserId, displayName },
    });
    if (status < 200 || status >= 300 || !data.ok || !data.code) {
      throw new Error(`IDQH referral failed (${status}): ${data.error ?? 'unknown error'}`);
    }
    return data;
  }

  async fetchPendingXpEvents(): Promise<PendingXpEvent[]> {
    const { status, data } = await this.requestJson<{
      readonly ok?: boolean;
      readonly events?: PendingXpEvent[];
      readonly error?: string;
    }>('/admin/xp-events', { method: 'GET' });
    if (status < 200 || status >= 300 || !data.ok) {
      throw new Error(`IDQH xp-events failed (${status}): ${data.error ?? 'unknown error'}`);
    }
    return Array.isArray(data.events) ? data.events : [];
  }

  async ackXpEvents(eventIds: readonly string[]): Promise<number> {
    if (eventIds.length === 0) {
      return 0;
    }
    const { status, data } = await this.requestJson<{
      readonly ok?: boolean;
      readonly removed?: number;
      readonly error?: string;
    }>('/admin/xp-events/ack', {
      method: 'POST',
      body: { eventIds },
    });
    if (status < 200 || status >= 300 || !data.ok) {
      throw new Error(`IDQH xp-events/ack failed (${status}): ${data.error ?? 'unknown error'}`);
    }
    return Number(data.removed ?? 0);
  }
}
