import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { ShellFsFileType } from "@oh-my-pi/pi-natives";
import * as connectionManager from "../../features/connections/lifecycle";
import * as sshCommand from "../../features/connections/command";
import { listRemoteDir, readRemoteFile, writeRemoteFile } from "../..";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";

const target = { name: "windows-response-fixture", host: "fixture" };

describe.skipIf(process.platform === "win32")("Windows SSH response handling", () => {
	beforeEach(() => {
		fakeSshTransport(() => "/tmp");
		vi.spyOn(connectionManager, "ensureHostInfo").mockResolvedValue({
			version: 4,
			os: "windows",
			shell: "cmd",
			compatEnabled: false,
		});
	});
	afterEach(() => vi.restoreAllMocks());

	it.each([
		["head -c 1048577 /dev/zero", /directory listing.*1 MiB/i],
		["printf 'file\\000unterminated'", /malformed directory/i],
		["printf 'file\\000..\\000'", /invalid directory/i],
		["printf 'file\\000back\\\\slash\\000'", /invalid directory/i],
		["printf 'file\\000../escape\\000'", /invalid directory/i],
		["printf 'unknown\\000file\\000'", /invalid directory/i],
		["printf '\\377'", /encoded data|encoding/i],
		["printf 'transport disconnected' >&2; exit 255", /transport disconnected/],
	] as const)("rejects invalid listing output: %s", async (script, error) => {
		vi.spyOn(sshCommand, "buildRemoteCommand").mockResolvedValue(["--fixture", script]);
		await expect(listRemoteDir(target, "/C:/tmp")).rejects.toThrow(error);
	});

	it.each(["read", "write"] as const)("preserves remote stderr on %s failures", async operation => {
		vi.spyOn(sshCommand, "buildRemoteCommand").mockResolvedValue([
			"--fixture",
			"printf 'Access denied to protected file' >&2; exit 1",
		]);
		const result =
			operation === "read"
				? readRemoteFile(target, "/C:/tmp/file", { maxBytes: 64 })
				: writeRemoteFile(target, "/C:/tmp/file", new Uint8Array(), {});
		await expect(result).rejects.toThrow(/Access denied to protected file/);
	});

	it("returns an empty directory without inventing entries", async () => {
		vi.spyOn(sshCommand, "buildRemoteCommand").mockResolvedValue(["--fixture", "exit 0"]);
		expect(await listRemoteDir(target, "/C:/empty")).toEqual([]);
	});

	it("sorts directories first while preserving drive names, whitespace and Unicode", async () => {
		vi.spyOn(sshCommand, "buildRemoteCommand").mockResolvedValue([
			"--fixture",
			"printf 'file\\000雪.txt\\000file\\000two words\\000dir\\000C:\\000'",
		]);
		expect(await listRemoteDir(target, "/")).toEqual([
			{ name: "C:", fileType: ShellFsFileType.Dir },
			...[
				{ name: "雪.txt", fileType: ShellFsFileType.File },
				{ name: "two words", fileType: ShellFsFileType.File },
			].sort((a, b) => a.name.localeCompare(b.name)),
		]);
	});

	it("aborts and times out in-flight directory transfers", async () => {
		vi.spyOn(sshCommand, "buildRemoteCommand").mockResolvedValue(["--fixture", "sleep 10"]);
		await expect(listRemoteDir(target, "/C:/tmp", { timeoutMs: 30 })).rejects.toThrow();
		const signal = AbortSignal.timeout(30);
		await expect(listRemoteDir(target, "/C:/tmp", { signal })).rejects.toThrow();
	});
});
