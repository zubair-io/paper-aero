/**
 * Per-project model choice persistence.
 *
 * Pure TypeScript, no dependencies. Stores a { endpoint, slug } pair for a
 * project in localStorage under a versioned, project-scoped key. Never stores
 * secrets (no tokens/keys are accepted or persisted).
 *
 * All functions are defensive: blocked localStorage (privacy mode, sandboxed
 * iframe, quota errors) and malformed persisted data degrade gracefully —
 * recall() returns null instead of throwing.
 */

/** Storage schema version. Bump when the stored shape changes. */
const SCHEMA_VERSION = 1;

/** Key prefix so this module never collides with other app keys. */
const KEY_PREFIX = "paper-aero.model-selection.v" + SCHEMA_VERSION + ".";

export interface ModelChoice {
  endpoint: string;
  slug: string;
}

/** Safely obtain localStorage; returns null when storage is blocked. */
function getStore(): Storage | null {
  try {
    const ls: Storage | undefined =
      typeof localStorage !== "undefined" ? localStorage : undefined;
    if (!ls) return null;
    return ls;
  } catch {
    return null;
  }
}

function storageKey(project: string): string {
  return KEY_PREFIX + encodeURIComponent(project);
}

function isString(v: unknown): v is string {
  return typeof v === "string";
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

/**
 * Remember the model choice for a project.
 *
 * Silently no-ops if inputs are invalid or storage is blocked.
 */
export function remember(
  project: string,
  endpoint: string,
  slug: string,
): void {
  if (
    !isNonEmptyString(project) ||
    !isNonEmptyString(endpoint) ||
    !isString(slug)
  ) {
    return;
  }
  const store = getStore();
  if (!store) return;
  try {
    const payload: ModelChoice = { endpoint, slug };
    store.setItem(storageKey(project), JSON.stringify(payload));
  } catch {
    // Quota / blocked storage: ignore.
  }
}

/**
 * Recall the model choice for a project, or null if none / invalid / blocked.
 *
 * Ignores persisted data that is not valid JSON or lacks string endpoint/slug.
 */
export function recall(project: string): ModelChoice | null {
  if (!isNonEmptyString(project)) return null;
  const store = getStore();
  if (!store) return null;
  let raw: string | null = null;
  try {
    raw = store.getItem(storageKey(project));
  } catch {
    return null;
  }
  if (raw == null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      isNonEmptyString((parsed as ModelChoice).endpoint) &&
      isString((parsed as ModelChoice).slug)
    ) {
      const { endpoint, slug } = parsed as ModelChoice;
      return { endpoint, slug };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Forget the model choice for a project. Safe to call when nothing is stored.
 */
export function forget(project: string): void {
  if (!isNonEmptyString(project)) return;
  const store = getStore();
  if (!store) return;
  try {
    store.removeItem(storageKey(project));
  } catch {
    // Blocked storage: nothing to forget.
  }
}
