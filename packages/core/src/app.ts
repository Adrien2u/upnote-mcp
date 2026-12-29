import { execFileSync } from 'child_process';

export function isUpNoteRunning(): boolean {
  const list = execFileSync('tasklist', ['/FI', 'IMAGENAME eq UpNote.exe', '/NH'], {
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
  const hidden = execFileSync('powershell', ['-NoProfile', '-Command', script], {
    encoding: 'utf-8', windowsHide: true,
  });
  return Number.parseInt(hidden, 10) > 0;
}
