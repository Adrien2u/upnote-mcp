import { execFileSync } from 'child_process';
import { join } from 'path';

/** Full path of a Windows tool, so a file of the same name elsewhere is never run instead. */
function systemTool(...parts: string[]): string {
  return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', ...parts);
}

export const powershellPath = (): string => systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe');

export function isUpNoteRunning(): boolean {
  const list = execFileSync(systemTool('tasklist.exe'), ['/FI', 'IMAGENAME eq UpNote.exe', '/NH'], {
    encoding: 'utf-8', windowsHide: true,
  });
  return /UpNote\.exe/i.test(list);
}

/**
 * True when UpNote runs with administrator rights that this process lacks, in
 * which case Windows hides its path from us and UpNote ignores our links.
 */
export function isUpNoteElevated(): boolean {
  const script = '@(Get-Process UpNote -ErrorAction SilentlyContinue | Where-Object { -not $_.Path }).Count';
  const hidden = execFileSync(powershellPath(), ['-NoProfile', '-Command', script], {
    encoding: 'utf-8', windowsHide: true,
  });
  return Number.parseInt(hidden, 10) > 0;
}
