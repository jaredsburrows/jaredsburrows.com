// One entry in static/js/talks.ts. .github/validate-talks.ts checks the values.
// Keep the required and optional fields the same in both.
interface Talk {
  /** YYYY-MM-DD. Sorted as a string, so it must be zero-padded. */
  date: string;
  title: string;
  /** Venue or conference name. */
  where: string;
  location?: string;
  /** Absolute https:// URL. */
  link?: string;
  /** Speaker Deck id: 32 hex characters. */
  speakerdeck?: string;
  /** YouTube id: 11 characters of [A-Za-z0-9_-]. */
  youtube?: string;
  /** One string per paragraph. */
  description?: string[];
}
