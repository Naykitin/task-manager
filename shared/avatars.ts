// Avatars a login can pick (Settings -> Account). Stored as the key, never the
// symbol, so the database only ever holds one of these words.
export const AVATARS = {
  fox: "🦊",
  cat: "🐱",
  dog: "🐶",
  panda: "🐼",
  koala: "🐨",
  owl: "🦉",
  frog: "🐸",
  octopus: "🐙",
  whale: "🐳",
  bee: "🐝",
  turtle: "🐢",
  unicorn: "🦄",
  rocket: "🚀",
  star: "⭐",
  sun: "☀️",
  moon: "🌙",
  fire: "🔥",
  bolt: "⚡",
  leaf: "🌿",
  cactus: "🌵",
  coffee: "☕",
  pizza: "🍕",
  tomato: "🍅",
  gem: "💎",
  palette: "🎨",
  music: "🎧",
  game: "🎮",
  book: "📚",
  laptop: "💻",
  wrench: "🔧",
} as const;

export type AvatarKey = keyof typeof AVATARS;
export const AVATAR_TONES = ["a", "b", "c", "d", "e", "f"] as const;
export type AvatarTone = (typeof AVATAR_TONES)[number];

export function isAvatarKey(v: unknown): v is AvatarKey {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(AVATARS, v);
}
export function isAvatarTone(v: unknown): v is AvatarTone {
  return typeof v === "string" && (AVATAR_TONES as readonly string[]).includes(v);
}
