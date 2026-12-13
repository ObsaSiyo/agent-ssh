import type { RemoteCommandRunner } from "../../contracts/transport";
import type { SSHConnectionTarget } from "../../contracts/connections";
import type { ShellFsDirEntry } from "@oh-my-pi/pi-natives";
import { DIRECTORY_MAX_BYTES, readDirectoryListing } from "@ssh/utils/directory-listing";
import { nativePath } from "./paths";
import { quotePowerShellLiteral } from "@ssh/utils/powershell-quote";

export async function windowsList(
	run: RemoteCommandRunner,
	target: SSHConnectionTarget,
	path: string,
	opts: { signal?: AbortSignal; timeoutMs?: number },
): Promise<ShellFsDirEntry[]> {
	const pipeline =
		path === "/"
			? `[IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady } | ` +
				`ForEach-Object { [pscustomobject]@{ Name = $_.Name.Substring(0,2); Type = 'dir' } }`
			: `Get-ChildItem -LiteralPath ${quotePowerShellLiteral(nativePath(path))} -Force | ForEach-Object { ` +
				`$type = if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) { 'symlink' } ` +
				`elseif ($_.PSIsContainer) { 'dir' } else { 'file' }; ` +
				`[pscustomobject]@{ Name = $_.Name; Type = $type } }`;
	const script =
		`$out = [Console]::OpenStandardOutput(); $utf8 = [Text.UTF8Encoding]::new($false); $size = 0; ` +
		`${pipeline} | ForEach-Object { ` +
		`$bytes = $utf8.GetBytes($_.Type + [char]0 + $_.Name + [char]0); $size += $bytes.Length; ` +
		`if ($size -gt ${DIRECTORY_MAX_BYTES}) { throw 'ssh://: directory listing exceeds the 1 MiB limit' }; ` +
		`$out.Write($bytes, 0, $bytes.Length) }`;
	using child = await run(target, script, opts);
	return await readDirectoryListing(child, true);
}
