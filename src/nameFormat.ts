const CUSTOM_EMOJI_RE = /<a?:[A-Za-z0-9_]+:\d+>/g;
const URL_RE = /https?:\/\/\S+/gi;
const NON_SPOKEN_RE = /[^\p{L}\p{N}\s]+/gu;
const MAX_NAME_LEN = 40;
const MAX_TTS_TEXT_LEN = 180;

function cleanFragment(raw: string): string {
  return String(raw || '')
    .replace(CUSTOM_EMOJI_RE, ' ')
    .replace(URL_RE, ' ')
    .replace(NON_SPOKEN_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LEN)
    .trim();
}

export function sanitizeSpokenName(displayName: string, fallbackUsername: string): string {
  const fromDisplay = cleanFragment(displayName);
  if (fromDisplay.length > 0) {
    return fromDisplay;
  }
  const fromUsername = cleanFragment(fallbackUsername);
  if (fromUsername.length > 0) {
    return fromUsername;
  }
  return 'ai đó';
}

export function formatAnnouncementText(template: string, spokenName: string): string {
  const base = String(template || '{name} đã vào kênh').trim() || '{name} đã vào kênh';
  const rendered = base.replace(/\{name\}/gi, spokenName).replace(/\s+/g, ' ').trim();
  return rendered.slice(0, MAX_TTS_TEXT_LEN).trim();
}
