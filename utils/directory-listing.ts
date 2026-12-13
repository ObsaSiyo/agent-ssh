import { ShellFsFileType, type ShellFsDirEntry } from "@oh-my-pi/pi-natives";
import { ConcatSink, type ptree } from "@oh-my-pi/pi-utils";

export const DIRECTORY_MAX_BYTES = 1024 * 1024;
const FILE_TYPES = new Set<string>(Object.values(ShellFsFileType));

/** Sort in place: directories first, then locale-aware names, across every backend. */
export function sortDirectoryEntries(entries: ShellFsDirEntry[]): ShellFsDirEntry[] {
	return entries.sort(
		(a, b) =>
			Number(b.fileType === ShellFsFileType.Dir) - Number(a.fileType === ShellFsFileType.Dir) ||
			a.name.localeCompare(b.name),
	);
}

/** Drain before awaiting exit; reject failed or oversized listings rather than returning partial scope. */
export async function readDirectoryListing(
	child: ptree.ChildProcess,
	windows = false,
): Promise<ShellFsDirEntry[]> {
	const buffer = new ConcatSink();
	let size = 0;
	for await (const chunk of child.proc.stdout) {
		size += chunk.length;
		if (size > DIRECTORY_MAX_BYTES)
			throw new Error(
				"ssh://: directory listing exceeds the 1 MiB limit; use a narrower directory scope",
			);
		buffer.append(chunk);
	}
	await child.exitedCleanly;
	const fields = new TextDecoder("utf-8", { fatal: true }).decode(buffer.flush()).split("\0");
	if (fields.pop() !== "" || fields.length % 2 !== 0)
		throw new Error("ssh://: malformed directory listing (expected NUL-delimited type/name pairs)");
	const entries: ShellFsDirEntry[] = [];
	for (let index = 0; index < fields.length; index += 2) {
		const fileType = fields[index];
		const name = fields[index + 1];
		if (
			!FILE_TYPES.has(fileType) ||
			!name ||
			name === "." ||
			name === ".." ||
			name.includes("/") ||
			(windows && name.includes("\\"))
		)
			throw new Error("ssh://: invalid directory entry");
		entries.push({ name, fileType: fileType as ShellFsFileType });
	}
	return sortDirectoryEntries(entries);
}
