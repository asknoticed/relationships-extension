/**
 * Public X profile fields, read from user objects X already returns to the
 * signed-in owner (follow lists and the DM inbox's `users` map). The recipe
 * names the paths, so field changes ship from the server. Only public profile
 * fields are read: no message text, no private account settings.
 */
import { getByPath } from "./recipe";

/** User-relative paths. Only `accountId` is required; unmapped fields are skipped. */
export type XUserFieldMap = {
  accountId: string;
  handle?: string;
  name?: string;
  description?: string;
  location?: string;
  profileImageUrl?: string;
  followersCount?: string;
  followingCount?: string;
  statusesCount?: string;
  isVerified?: string;
  createdAt?: string;
};

/** The wire shape sent to noticed. An absent field is unknown; an empty bio or location was cleared on X. */
export type XProfile = {
  accountId: string;
  handle?: string;
  name?: string;
  description?: string;
  location?: string;
  profileImageUrl?: string;
  followersCount?: number;
  followingCount?: number;
  statusesCount?: number;
  isVerified?: boolean;
  /** ISO 8601. */
  createdAt?: string;
};

/**
 * Fields a connection row does not already carry (name, handle, id do). The
 * bio is kept: the row's headline drops an empty one, and a cleared bio must
 * reach noticed as empty.
 */
export type XProfileExtras = Omit<XProfile, "accountId" | "handle" | "name">;

const TEXT_LIMITS = { handle: 50, name: 200, description: 1_000, location: 200 } as const;

function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t ? t.slice(0, limit) : undefined;
}

/** Bio and location: an empty value is sent, so a cleared field clears in noticed. */
function clearableText(value: unknown, limit: number): string | undefined {
  return typeof value === "string" ? value.trim().slice(0, limit) : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2_048) return undefined;
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

function isoDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function extractXUser(user: unknown, map: XUserFieldMap): XProfile | null {
  if (!user || typeof user !== "object") return null;
  const read = (path: string | undefined) => (path ? getByPath(user, path) : undefined);
  const id = read(map.accountId);
  const accountId = typeof id === "number" && Number.isSafeInteger(id) ? String(id) : id;
  if (typeof accountId !== "string" || !/^\d{1,30}$/.test(accountId)) return null;
  const verified = read(map.isVerified);
  const fields: Omit<XProfile, "accountId"> = {
    handle: text(read(map.handle), TEXT_LIMITS.handle),
    name: text(read(map.name), TEXT_LIMITS.name),
    description: clearableText(read(map.description), TEXT_LIMITS.description),
    location: clearableText(read(map.location), TEXT_LIMITS.location),
    profileImageUrl: httpsUrl(read(map.profileImageUrl)),
    followersCount: count(read(map.followersCount)),
    followingCount: count(read(map.followingCount)),
    statusesCount: count(read(map.statusesCount)),
    isVerified: typeof verified === "boolean" ? verified : undefined,
    createdAt: isoDate(read(map.createdAt)),
  };
  const out: XProfile = { accountId };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

export function xProfileExtras(profile: XProfile): XProfileExtras {
  const { accountId: _id, handle: _h, name: _n, ...extras } = profile;
  return extras;
}

/** One profile per account; earlier lists win, later ones fill missing fields. */
export function mergeXProfiles(lists: XProfile[][]): XProfile[] {
  const byId = new Map<string, XProfile>();
  for (const list of lists) {
    for (const profile of list) {
      const existing = byId.get(profile.accountId);
      byId.set(profile.accountId, existing ? { ...profile, ...existing } : profile);
    }
  }
  return [...byId.values()];
}
