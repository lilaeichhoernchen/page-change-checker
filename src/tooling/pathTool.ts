import { execFileSync } from 'node:child_process';
import type {
  ExecFileSyncOptions,
  ExecFileSyncOptionsWithBufferEncoding,
  ExecFileSyncOptionsWithStringEncoding
} from 'node:child_process';

/** Developer tools resolved from the operator's PATH. */
export type PathTool = 'git' | 'docker';

/**
 * Run a developer tool from PATH. These checks run on the developer's own machine
 * or CI runner, where git and docker are intentionally whatever the operator
 * installed; pinning absolute paths would break Windows, macOS and Homebrew setups.
 * Arguments are always passed as an array (no shell), so PATH only selects the binary.
 */
export function runPathTool(
  tool: PathTool,
  args: readonly string[],
  options: ExecFileSyncOptionsWithStringEncoding
): string;
export function runPathTool(
  tool: PathTool,
  args: readonly string[],
  options?: ExecFileSyncOptionsWithBufferEncoding
): Buffer;
export function runPathTool(
  tool: PathTool,
  args: readonly string[],
  options?: ExecFileSyncOptions
): string | Buffer;
export function runPathTool(
  tool: PathTool,
  args: readonly string[],
  options?: ExecFileSyncOptions
): string | Buffer {
  return execFileSync(tool, args, options); // NOSONAR(typescript:S4036) see function comment
}
