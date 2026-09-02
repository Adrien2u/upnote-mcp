import { describe, it, expect, vi, beforeEach } from 'vitest';
import { join } from 'path';

// Set up a fake APPDATA before importing
const FAKE_APPDATA = 'C:\\FakeUsers\\TestUser\\AppData\\Roaming';

vi.stubEnv('APPDATA', FAKE_APPDATA);

// Mock fs to control file existence
vi.mock('fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('fs')>();
  return {
    ...original,
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
  };
});

import { existsSync, readFileSync } from 'fs';
import {
  getDbPath,
  getConfigPath,
  getDataVersion,
  assertSchemaCompatible,
  warnUnknownDataVersion,
  KNOWN_DATA_VERSIONS,
} from '../paths.js';
import { createTestDb } from './fixtures/db.js';

const mockExists = existsSync as ReturnType<typeof vi.fn>;
const mockRead = readFileSync as ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockExists.mockReset();
  mockRead.mockReset();
});

describe('getDbPath', () => {
  it('returns path inside APPDATA/UpNote', () => {
    mockExists.mockReturnValue(true);
    const p = getDbPath();
    expect(p).toContain('UpNote');
    expect(p).toContain('upnote.sqlite3');
  });

  it('uses APPDATA environment variable', () => {
    mockExists.mockReturnValue(true);
    const p = getDbPath();
    expect(p.startsWith(FAKE_APPDATA)).toBe(true);
  });

  it('throws when database file does not exist', () => {
    mockExists.mockReturnValue(false);
    expect(() => getDbPath()).toThrow(/not found/);
  });

  it('throws when APPDATA is not set', () => {
    vi.stubEnv('APPDATA', '');
    mockExists.mockReturnValue(false);
    expect(() => getDbPath()).toThrow();
    vi.stubEnv('APPDATA', FAKE_APPDATA); // restore
  });
});

describe('getConfigPath', () => {
  it('returns path to config.json inside UpNote folder', () => {
    const p = getConfigPath();
    expect(p).toContain('config.json');
    expect(p).toContain('UpNote');
  });
});

describe('getDataVersion', () => {
  it('returns dataVersion from config.json', () => {
    mockExists.mockReturnValue(true);
    mockRead.mockReturnValue(JSON.stringify({ dataVersion: 16 }));
    expect(getDataVersion()).toBe(16);
  });

  it('returns -1 when config.json does not exist', () => {
    mockExists.mockReturnValue(false);
    expect(getDataVersion()).toBe(-1);
  });

  it('returns -1 when config.json has no dataVersion', () => {
    mockExists.mockReturnValue(true);
    mockRead.mockReturnValue(JSON.stringify({ isDarkTheme: true }));
    expect(getDataVersion()).toBe(-1);
  });

  it('returns -1 on JSON parse error', () => {
    mockExists.mockReturnValue(true);
    mockRead.mockReturnValue('not-valid-json{{{');
    expect(getDataVersion()).toBe(-1);
  });
});

// ---------------------------------------------------------------------------
// Capability check (replaces the hard EXPECTED_DATA_VERSION pin).
// UpNote 9.22 migrated config.json to dataVersion 17 (Workspaces); the old pin
// threw on every DB open, taking every tool down. The adapter must depend on
// the columns it reads, not on a version number.
// ---------------------------------------------------------------------------
describe('assertSchemaCompatible', () => {
  it('accepts the current UpNote schema', () => {
    const db = createTestDb();
    expect(() => assertSchemaCompatible(db)).not.toThrow();
    db.close();
  });

  it('throws naming the missing column when a required column is absent', () => {
    const db = createTestDb();
    db.exec('ALTER TABLE notes DROP COLUMN summary');
    expect(() => assertSchemaCompatible(db)).toThrow(/summary/);
    db.close();
  });

  it('throws naming the missing table when a required table is absent', () => {
    const db = createTestDb();
    db.exec('DROP TABLE tags');
    expect(() => assertSchemaCompatible(db)).toThrow(/tags/);
    db.close();
  });
});

describe('warnUnknownDataVersion', () => {
  it('does not throw on an unknown future dataVersion', () => {
    mockExists.mockReturnValue(true);
    mockRead.mockReturnValue(JSON.stringify({ dataVersion: 999 }));
    expect(() => warnUnknownDataVersion()).not.toThrow();
  });

  it('warns on stderr for an unknown dataVersion', () => {
    mockExists.mockReturnValue(true);
    mockRead.mockReturnValue(JSON.stringify({ dataVersion: 999 }));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnUnknownDataVersion();
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('999'));
    spy.mockRestore();
  });

  it('stays silent for a known dataVersion', () => {
    mockExists.mockReturnValue(true);
    mockRead.mockReturnValue(JSON.stringify({ dataVersion: 17 }));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnUnknownDataVersion();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('stays silent when config.json is unreadable (-1)', () => {
    mockExists.mockReturnValue(false);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnUnknownDataVersion();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('treats both 16 and 17 as known', () => {
    expect(KNOWN_DATA_VERSIONS).toContain(16);
    expect(KNOWN_DATA_VERSIONS).toContain(17);
  });
});
