import type { PosixBackendDependencies } from "./dependencies";
import type { SSHConnectionTarget } from "../../contracts/connections";
import { quotePosixArgument } from "../../utils/shell-quote";
import { resolvePosixShell } from "./shell";
import type { ShellFsDirEntry } from "@oh-my-pi/pi-natives";
import { readDirectoryListing } from "@ssh/utils/directory-listing";

/**
 * List immediate children as NUL-delimited type/name pairs, including dotfiles
 * and preserving whitespace/newlines in names. POSIX find's prune expression
 * limits traversal to one level; -exec passes names as argv, never shell text.
 * Read at most 1 MiB and refuse oversized listings instead of searching only
 * part of a directory. A find/cd failure propagates, not an empty listing.
 */
export async function listRemoteDir(
	deps: PosixBackendDependencies,
	target: SSHConnectionTarget,
	remotePath: string,
	opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ShellFsDirEntry[]> {
	const shell = await resolvePosixShell(deps, target, opts);
	const classify =
		`for p do ` +
		`if [ -L "$p" ]; then t=symlink; elif [ -d "$p" ]; then t=dir; ` +
		`elif [ -f "$p" ]; then t=file; elif [ -p "$p" ]; then t=fifo; ` +
		`elif [ -S "$p" ]; then t=socket; elif [ -c "$p" ]; then t=char; ` +
		`elif [ -b "$p" ]; then t=block; else continue; fi; ` +
		`printf '%s\\000%s\\000' "$t" "\${p#./}"; done`;
	const script =
		`cd ${quotePosixArgument(remotePath)} && ` +
		`LC_ALL=C find . ! -name . -prune -exec ${shell} -c ${quotePosixArgument(classify)} ${shell} {} +\n`;
	// The script goes over stdin: as a `-c` argument its nested quoting passes through the login shell first, which
	// fish and csh parse differently from POSIX shells.
	using child = await deps.spawn(target, `${shell} -s`, opts, new TextEncoder().encode(script));
	return await readDirectoryListing(child);
}
