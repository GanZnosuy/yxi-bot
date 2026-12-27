export type VoiceStyle =
  | 'tawa'
  | 'tawa_clip'
  | 'nhat_anime'
  | 'anime'
  | 'waifu'
  | 'chibi'
  | 'goc';

export interface GuildAnnouncerSettings {
  readonly enabled: boolean;
  readonly announceLeave: boolean;
  readonly onlyWhenOthersPresent: boolean;
  readonly voiceStyle: VoiceStyle;
  readonly joinTemplate: string;
  readonly leaveTemplate: string;
  readonly customNames: Readonly<Record<string, string>>;
}

export type AnnouncementEventType = 'join' | 'leave';

export interface AnnouncementJob {
  readonly channelId: string;
  readonly eventType: AnnouncementEventType;
  readonly text: string;
  readonly spokenName?: string;
  readonly userId: string;
  readonly createdAt: number;
}
