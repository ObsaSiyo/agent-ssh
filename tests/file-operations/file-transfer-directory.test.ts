import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ShellFsFileType } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as connectionManager from "../../features/connections/command";
import { listRemoteDir } from "../..";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";

const target = { name: "directory-fixture", host: "fixture" };

// The fake remote is the local filesystem behind a POSIX shell.
describe.skipIf(process.platform === "win32")("SSH structured directory transport", () => {
	let dir: TempDir;
	let fixture: string;
	let onSpawn: (() => void) | undefined;

	beforeEach(() => {
		dir = TempDir.createSync("ssh-directory-");
		fixture = dir.path();
		onSpawn = undefined;
		fakeSshTransport(
			() => fixture,
			() => onSpawn?.(),
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await dir.remove();
	});

	it("preserves newline, whitespace and metacharacter filenames as single typed entries", async () => {
		const files = [
			"two words.txt",
			"line\nbreak.txt",
			"quote' #?% $.txt",
			".hidden",
			"back\\slash",
		];
		await fs.mkdir(path.join(fixture, "sub directory"));
		for (const name of files) {
			await Bun.write(path.join(fixture, name), "text\n");
		}
		await fs.symlink(path.join(fixture, "sub directory"), path.join(fixture, "link"));
		const entries = await listRemoteDir(target, fixture);
		expect(entries).toContainEqual({ name: "sub directory", fileType: ShellFsFileType.Dir });
		expect(entries).toContainEqual({ name: "link", fileType: ShellFsFileType.Symlink });
		for (const name of files) {
			expect(entries).toContainEqual({ name, fileType: ShellFsFileType.File });
		}
		expect(entries.map(entry => entry.name)).toEqual([
			"sub directory",
			...[...files, "link"].sort((a, b) => a.localeCompare(b)),
		]);
	});

	it.each([
		["head -c 1048577 /dev/zero", /directory listing.*1 MiB/i],
		["printf 'file\\000unterminated'", /(?:invalid|malformed) directory/i],
		["printf 'unknown\\000file\\000'", /invalid directory/i],
		["printf 'file\\000../escape\\000'", /invalid directory/i],
		["printf '\\377'", /encoded data|encoding/i],
		["printf 'SSH transport disconnected' >&2; exit 255", /SSH transport disconnected/],
	] as const)("rejects invalid directory responses from %s", async (command, error) => {
		vi.spyOn(connectionManager, "buildRemoteCommand").mockResolvedValue(["--fixture", command]);
		await expect(listRemoteDir(target, fixture)).rejects.toThrow(error);
	});

	it("rejects a missing directory instead of returning an empty listing", async () => {
		await expect(listRemoteDir(target, `${fixture}/missing`)).rejects.toThrow(
			/No such file|can't cd|cannot cd/i,
		);
	});

	it("cancels an in-flight directory transfer without returning a partial listing", async () => {
		const controller = new AbortController();
		vi.spyOn(connectionManager, "buildRemoteCommand").mockResolvedValue(["--fixture", "sleep 30"]);
		onSpawn = () => controller.abort(new Error("directory transfer cancelled"));
		await expect(listRemoteDir(target, fixture, { signal: controller.signal })).rejects.toThrow(
			/cancel|abort/i,
		);
	});
});
