import { describe, expect, it } from "bun:test";
import {
	buildRemoteCommand,
	extractProbePayload,
	findProbeMarker,
	HOST_PROBE_MARKER,
	osFromUname,
	parseHostInfo,
	type SSHConnectionTarget,
	TRANSFER_PROBE_MARKER,
} from "../..";

const TARGET: SSHConnectionTarget = { name: "h", host: "h" };

describe("buildRemoteCommand stdin handling", () => {
	it("omits -n when allowStdin is set so the remote command reads piped stdin", async () => {
		const args = await buildRemoteCommand(TARGET, "cat", { allowStdin: true });
		expect(args).not.toContain("-n");
	});
});

describe("SSH probe recovery", () => {
	it.each([
		[
			`Last login: earlier\nWelcome\n${HOST_PROBE_MARKER}linux-gnu|/bin/bash|5.2.21`,
			"",
			"linux-gnu|/bin/bash|5.2.21",
		],
		["", `noise\n${HOST_PROBE_MARKER}darwin|/bin/zsh|\n`, "darwin|/bin/zsh|"],
		["login banner\n", "stderr noise\n", null],
	])("extracts a host payload past login banners (#3719), stdout %s", (stdout, stderr, payload) => {
		expect(extractProbePayload(stdout, stderr)).toBe(payload);
	});

	it.each([
		[`${TRANSFER_PROBE_MARKER}Linux\n`, "", "Linux\n"],
		["", `dotfile noise\n${TRANSFER_PROBE_MARKER}Darwin\n`, "Darwin\n"],
		[`${TRANSFER_PROBE_MARKER}Linux`, `${TRANSFER_PROBE_MARKER}stale`, "Linux"],
		["noise", "more noise", null],
	])(
		"prefers a transfer marker in stdout but can recover from stderr (#3722), stdout %s",
		(stdout, stderr, tail) => {
			expect(findProbeMarker(stdout, stderr, TRANSFER_PROBE_MARKER)).toBe(tail);
		},
	);

	it.each([
		["Linux", "linux"],
		["GNU/Linux", "linux"],
		["Darwin", "macos"],
		["MINGW64_NT-10.0", "windows"],
		["MSYS_NT-10.0", "windows"],
		["CYGWIN_NT-10.0", "windows"],
		["SunOS", undefined],
		["", undefined],
	] as const)("classifies the OS reported by a verified transfer shell: %s", (uname, os) => {
		expect(osFromUname(uname)).toBe(os);
	});

	it.each([
		[4, "bash", "bash"],
		[4, "fish", undefined],
		[3, undefined, undefined],
	] as const)(
		"recovers only verified POSIX shells from cached host info (v%i, %s)",
		(version, transferShell, expected) => {
			const info = { version, os: "linux", shell: "unknown", compatEnabled: false };
			const parsed = parseHostInfo(transferShell ? { ...info, transferShell } : info);
			expect(parsed?.transferShell).toBe(expected);
		},
	);
});

describe("cached host metadata normalization", () => {
	it("normalizes legacy OS and shell values without losing verified capabilities", () => {
		expect(
			parseHostInfo({
				version: 3,
				os: " Darwin ",
				shell: "/bin/ZSH",
				transferShell: "zsh",
				compatShell: "sh",
				compatEnabled: true,
				extension: "ignored",
			}),
		).toEqual({
			version: 3,
			os: "macos",
			shell: "zsh",
			transferShell: "zsh",
			compatShell: "sh",
			compatEnabled: true,
		});
	});

	it.each([null, undefined, false, 0, "linux"])("rejects non-object cache roots: %s", value => {
		expect(parseHostInfo(value)).toBeNull();
	});

	it.each([
		[{}],
		[[]],
		[
			{
				version: "4",
				os: 42,
				shell: "/bin/tcsh",
				transferShell: "fish",
				compatShell: "powershell",
				compatEnabled: "true",
			},
		],
	])("defaults invalid fields without inventing shell capabilities", value => {
		expect(parseHostInfo(value)).toEqual({
			version: 0,
			os: "unknown",
			shell: "unknown",
			transferShell: undefined,
			compatShell: undefined,
			compatEnabled: false,
		});
	});

	it.each([NaN, Infinity, -Infinity])("preserves non-current numeric versions: %s", version => {
		expect(parseHostInfo({ version })?.version).toBe(version);
	});
});
