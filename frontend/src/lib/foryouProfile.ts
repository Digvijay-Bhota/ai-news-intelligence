/**
 * localStorage access for the /foryou profile. Storage can be missing (SSR,
 * blocked cookies), throw on read or write (privacy modes, quota), or hold
 * junk; none of that may break the page, so every call is guarded and a bad
 * read becomes an empty profile.
 */
import { emptyProfile, parseProfile, serializeProfile, type ForYouProfile } from './foryouRanking';

export const FORYOU_PROFILE_KEY = 'ai_news_foryou_profile_v1';

export function loadProfile(now: number = Date.now()): ForYouProfile {
  try {
    return parseProfile(window.localStorage.getItem(FORYOU_PROFILE_KEY), now);
  } catch {
    return emptyProfile();
  }
}

/** Returns false when the profile could not be stored (it still works for this visit). */
export function saveProfile(profile: ForYouProfile): boolean {
  try {
    window.localStorage.setItem(FORYOU_PROFILE_KEY, serializeProfile(profile));
    return true;
  } catch {
    return false;
  }
}

export function clearProfile(): boolean {
  try {
    window.localStorage.removeItem(FORYOU_PROFILE_KEY);
    return true;
  } catch {
    return false;
  }
}
