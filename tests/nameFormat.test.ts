import { describe, expect, it } from 'vitest';
import { formatAnnouncementText, sanitizeSpokenName } from '../src/nameFormat.js';

describe('nameFormat', () => {
  it('strips custom emojis, URLs, and symbols while preserving Vietnamese letters', () => {
    expect(sanitizeSpokenName('★ <:vip:12345> Minh Quân ★', 'minhquan')).toBe('Minh Quân');
    expect(sanitizeSpokenName('https://example.com 🔥', 'tuan_vn')).toBe('tuan vn');
    expect(sanitizeSpokenName('✨✨✨', '!!!')).toBe('ai đó');
  });

  it('replaces {name} placeholder and trims to TTS length limit', () => {
    expect(formatAnnouncementText('{name} đã vào kênh', 'Mùa Hè')).toBe('Mùa Hè đã vào kênh');
    expect(formatAnnouncementText('', 'An')).toBe('An đã vào kênh');
    expect(formatAnnouncementText('{name}', 'a'.repeat(220)).length).toBe(180);
  });
});
