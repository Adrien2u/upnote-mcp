import { join } from 'path';
import { existsSync, readFileSync } from 'fs';

export function getDbPath(): string {
  const appdata = process.env['APPDATA'];
  if (!appdata) throw new Error('APPDATA environment variable not set');

  const dbPath = join(appdata, 'UpNote', 'upnote.sqlite3');
  if (!existsSync(dbPath)) {
    throw new Error(`UpNote database not found at: ${dbPath}\nEnsure UpNote is installed and has been launched at least once.`);
  }
  return dbPath;
}

export function getConfigPath(): string {
  const appdata = process.env['APPDATA'];
  if (!appdata) throw new Error('APPDATA environment variable not set');
  return join(appdata, 'UpNote', 'config.json');
}

export function getDataVersion(): number {
  const configPath = getConfigPath();
  if (!existsSync(configPath)) return -1;
  try {
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as { dataVersion?: number };
    return config.dataVersion ?? -1;
  } catch {
    return -1;
  }
}

/**
 * Data versions this adapter has been seen working against.
 * 16 = pre-Workspaces, 17 = UpNote 9.22 Workspaces migration.
 * This list drives a warning only — never a failure. Compatibility is decided
 * by assertSchemaCompatible(), which checks the columns we actually read.
 */
export const KNOWN_DATA_VERSIONS: readonly number[] = [16, 17];

/** Columns each table must expose for the adapter's queries to work. */
const REQUIRED_COLUMNS: Record<string, readonly string[]> = {
  notes: [
    'id', 'html', 'text', 'title', 'summary', 'updatedAt', 'createdAt',
    'synced', 'trashed', 'deleted', 'revision', 'hasTodo', 'isTemplate', 'bookmarked', 'pinned',
    'notebookLinks', 'tagLinks',
  ],
  notebooks: ['id', 'title', 'deleted', 'inactive', 'synced', 'notes', 'childNotebooks'],
  tags: ['id', 'title', 'deleted'],
};

/** Minimal structural type so this module stays free of a better-sqlite3 import. */
interface Queryable {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

/**
 * Verify the live database exposes everything the adapter reads.
 *
 * Replaces the old EXPECTED_DATA_VERSION pin, which threw on any UpNote data
 * migration and took all tools down even when the schema was still compatible.
 * Throws only when a table or column we genuinely depend on is missing, and
 * names it so the failure is actionable.
 */
export function assertSchemaCompatible(db: Queryable): void {
  const version = getDataVersion();
  const suffix = ` (UpNote dataVersion ${version === -1 ? 'unknown' : version})`;

  const tables = new Set(
    (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>)
      .map((r) => r.name)
  );

  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    if (!tables.has(table)) {
      throw new Error(
        `UpNote database is missing the required table "${table}"${suffix}. ` +
        `The adapter cannot read this database.`
      );
    }

    const present = new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => r.name)
    );
    const missing = columns.filter((c) => !present.has(c));
    if (missing.length > 0) {
      throw new Error(
        `UpNote table "${table}" is missing required column(s): ${missing.join(', ')}${suffix}. ` +
        `UpNote's schema changed in a way this adapter does not yet handle.`
      );
    }
  }
}

/**
 * Emit a one-line stderr notice when UpNote reports a dataVersion we have not
 * validated against. Never throws — an unrecognised version is a heads-up, not
 * an outage.
 */
export function warnUnknownDataVersion(): void {
  const version = getDataVersion();
  if (version === -1 || KNOWN_DATA_VERSIONS.includes(version)) return;
  console.error(
    `[upnote] Unrecognised UpNote dataVersion ${version} (known: ${KNOWN_DATA_VERSIONS.join(', ')}). ` +
    `Proceeding — schema compatibility is checked per-column. Report issues upstream if tools misbehave.`
  );
}
