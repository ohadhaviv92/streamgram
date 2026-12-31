const ARABIC_SEASON_ORDINALS = [
  "الاول", "الثاني", "الثالث", "الرابع", "الخامس", "السادس", "السابع", "الثامن", "التاسع", "العاشر",
];
// "الموسم الثاني عشر" is season 12, not season 2: leave compound ordinals alone.
const ARABIC_SEASON = new RegExp(
  "(^| )الموسم (" + ARABIC_SEASON_ORDINALS.join("|") + ")(?= |$)(?! (?:عشر|والعشر|والثلاث))", "gu",
);

/**
 * Unify letters and digits that Arabic uploaders use interchangeably: أ إ آ ٱ / ا, ى / ي, ة / ه,
 * the decorative tatweel (ـ), and Arabic-Indic or Persian digits. Other scripts are unchanged.
 */
export function foldArabic(value: string): string {
  return value
    .replace(/\u0640|\u0670/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x6f0));
}

/** Remove release separators and optional vowel marks, keeping the original spelling. */
export function cleanSearchText(value: string): string {
  return value.normalize("NFKC").toLowerCase()
    .replace(/[\u0591-\u05bd\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7\u064b-\u065f\ufe0f\u20e3]/g, "")
    .replace(/['’׳]/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}

/** Comparison form of a title or file name. Word order is unchanged. */
export function normalizeSearchText(value: string): string {
  return foldArabic(cleanSearchText(value))
    .replace(ARABIC_SEASON, (_match, start: string, ordinal: string) =>
      `${start}الموسم ${ARABIC_SEASON_ORDINALS.indexOf(ordinal) + 1}`);
}

/** Both arguments are already normalized. */
export function containsTitle(text: string, title: string): boolean {
  return Boolean(title) && (" " + text + " ").includes(" " + title + " ");
}

export interface MediaIndicators {
  subtitleIndicators: string[];
  dubbedIndicators: string[];
}

export function matchMediaIndicators(text: string, languages: MediaIndicators[]) {
  const normalized = normalizeSearchText(text);
  const matches = (indicator: string) => containsTitle(normalized, normalizeSearchText(indicator));
  return {
    hasSubtitles: languages.some((lang) => lang.subtitleIndicators.some(matches)),
    isDubbed: languages.some((lang) => lang.dubbedIndicators.some(matches)),
  };
}
