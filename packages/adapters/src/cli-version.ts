import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

/** Null if the command is not installed, not on PATH, or unresponsive. */
export async function readCliVersion(command: 'claude' | 'codex'): Promise<string | null> {
  const windows = process.env['SystemRoot'] ?? 'C:\\Windows';
  // npm installs .cmd shims on Windows, which only cmd.exe can execute. The command line is
  // constant, so no input reaches the shell. Windows looks for programs in the working directory
  // first, so that must not be a folder whose content someone else controls.
  const [file, args] =
    process.platform === 'win32'
      ? [join(windows, 'System32', 'cmd.exe'), ['/d', '/s', '/c', `${command} --version`]]
      : [command, ['--version']];
  try {
    const { stdout } = await promisify(execFile)(file, args, {
      cwd: process.platform === 'win32' ? windows : homedir(),
      timeout: 10_000,
      windowsHide: true,
    });
    return /\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? null;
  } catch {
    return null;
  }
}
