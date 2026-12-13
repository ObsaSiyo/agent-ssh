import { logger } from "@oh-my-pi/pi-utils";
import { z } from "zod";
import type { SSHConnectionTarget, SSHHostInfo, SSHHostShell } from "../../contracts/connections";

export const HOST_INFO_VERSION = 4;

const osSchema = z
	.string()
	.trim()
	.toLowerCase()
	.transform(value => (value === "darwin" ? "macos" : value))
	.pipe(z.enum(["windows", "linux", "macos", "unknown"]))
	.catch("unknown");
const compatShellSchema = z.enum(["bash", "sh"]).optional().catch(undefined);
const transferShellSchema = z.enum(["sh", "bash", "zsh"]).optional().catch(undefined);
const compatEnabledSchema = z.boolean().catch(false);
// Preserve legacy numeric versions; refresh policy, not parsing, decides whether they are current.
const versionSchema = z.custom<number>(value => typeof value === "number").catch(0);

export function parseShell(value: unknown): SSHHostShell | null {
	if (typeof value !== "string") return null;
	const normalized = value.trim().toLowerCase();
	if (!normalized) return "unknown";
	if (normalized.includes("bash")) return "bash";
	if (normalized.includes("zsh")) return "zsh";
	if (normalized.includes("pwsh") || normalized.includes("powershell")) return "powershell";
	if (normalized.includes("cmd.exe") || normalized === "cmd") return "cmd";
	// Only genuine POSIX sh-family by basename — fish/csh/tcsh also end in "sh"
	// but are non-POSIX (csh/tcsh history-expand `!`), so they fall through to
	// "unknown" and are refused by the ssh:// transfer guard.
	const base = normalized.slice(normalized.lastIndexOf("/") + 1);
	if (base === "sh" || base === "dash" || base === "ash" || base === "ksh" || base === "mksh")
		return "sh";
	return "unknown";
}

export function applyCompatOverride(host: SSHConnectionTarget, info: SSHHostInfo): SSHHostInfo {
	const compatShell =
		info.compatShell ??
		(info.os === "windows" && info.shell === "bash"
			? "bash"
			: info.os === "windows" && info.shell === "sh"
				? "sh"
				: undefined);
	const compatEnabled =
		host.compat === false ? false : info.os === "windows" && compatShell !== undefined;
	if (host.compat === true && !compatShell) {
		logger.warn("SSH compat requested but no compatible shell detected", {
			host: host.name,
			shell: info.shell,
		});
	}
	return { ...info, version: info.version ?? 0, compatShell, compatEnabled };
}

/**
 * Parse a raw cache-file value (or any unknown) into a normalized
 * {@link SSHHostInfo}, dropping fields that don't pass the per-field guards.
 * Exported so cache-layer round-tripping (incl. the new `transferShell`
 * field, #3719) is testable without touching disk.
 */
export function parseHostInfo(value: unknown): SSHHostInfo | null {
	if (!value || typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	return {
		version: versionSchema.parse(record.version),
		os: osSchema.parse(record.os),
		shell: parseShell(record.shell) ?? "unknown",
		transferShell: transferShellSchema.parse(record.transferShell),
		compatShell: compatShellSchema.parse(record.compatShell),
		compatEnabled: compatEnabledSchema.parse(record.compatEnabled),
	};
}

export function shouldRefreshHostInfo(host: SSHConnectionTarget, info: SSHHostInfo): boolean {
	if (info.version !== HOST_INFO_VERSION) return true;
	if (info.os === "unknown") return true;
	if (info.os !== "windows" && info.compatEnabled) return true;
	if (info.os === "windows" && info.compatEnabled && !info.compatShell) return true;
	if (info.os === "windows" && info.compatShell === "bash" && info.shell === "unknown") return true;
	if (host.compat === true && info.os === "windows" && !info.compatShell) return true;
	// A non-Windows host with no verified POSIX transfer shell is ambiguous —
	// either the probe never ran capability checks, or every candidate failed.
	// Re-probe rather than letting the ssh:// transfer guard reject it on a
	// stale `shell: "unknown"` classification (#3719).
	if (info.os !== "windows" && !info.transferShell) return true;
	return false;
}
