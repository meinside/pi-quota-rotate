/**
 * Configuration and file locations.
 *
 * Files live next to pi's own configuration by default, because pi keeps
 * everything (settings, credentials, caches, logs, sessions) under one agent
 * directory rather than splitting them across XDG locations. `QUOTA_ROTATE_DIR`
 * overrides where the state file goes for anyone who prefers otherwise.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config, ResumePolicy } from "./types.ts";

export const CONFIG_FILE = "quota-rotate.json";
export const STATE_DIR_NAME = "quota-rotate";
export const ENV_STATE_DIR = "QUOTA_ROTATE_DIR";

const RESUME_POLICIES: ResumePolicy[] = ["always", "ask", "unless-tools-ran", "never"];

/** How long the `ask` policy waits before continuing on its own. */
export const ASK_TIMEOUT_MS = 30_000;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const DEFAULTS: Config = {
	enabled: true,
	chain: [],
	waitAndResume: false,
	maxRotationsPerRun: 4,
	resume: "always",
	defaultCooldownMs: { transient: MINUTE, hardQuota: 6 * HOUR },
	periodicFloorMs: 30 * MINUTE,
	manualOverrideGraceMs: 15 * MINUTE,
	classify: { hardQuota: [], transient: [] },
	recordUnmatched: true,
};

/** How long a model's failure count is remembered after its cooldown expires. */
export const FAILURE_MEMORY_MS = 24 * HOUR;

export function globalConfigPath(agentDir: string): string {
	return join(agentDir, CONFIG_FILE);
}

export function projectConfigPath(cwd: string, configDirName: string): string {
	return join(cwd, configDirName, CONFIG_FILE);
}

export function stateDir(agentDir: string): string {
	const override = process.env[ENV_STATE_DIR];
	return override && override.length > 0 ? override : join(agentDir, STATE_DIR_NAME);
}

/**
 * Global config, overridden by the project's own file when the project is
 * trusted. Untrusted project files are ignored, matching how pi gates
 * project-local configuration.
 */
export function loadConfig(options: {
	agentDir: string;
	cwd: string;
	configDirName: string;
	projectTrusted: boolean;
}): Config {
	const global = readConfigFile(globalConfigPath(options.agentDir));
	const project = options.projectTrusted
		? readConfigFile(projectConfigPath(options.cwd, options.configDirName))
		: {};
	return mergeConfig(DEFAULTS, global, project);
}

function readConfigFile(path: string): Partial<Config> {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		// Accept both a bare object and a `quotaRotate` section, so the file can be
		// dropped in as-is or pasted from a larger settings example.
		const source = parsed as Record<string, unknown>;
		const section = source.quotaRotate;
		return (typeof section === "object" && section !== null ? section : source) as Partial<Config>;
	} catch {
		return {};
	}
}

export function mergeConfig(...layers: Partial<Config>[]): Config {
	const merged: Config = structuredClone(DEFAULTS);
	for (const layer of layers) {
		if (typeof layer.enabled === "boolean") merged.enabled = layer.enabled;
		if (Array.isArray(layer.chain)) merged.chain = layer.chain.filter(isString);
		if (typeof layer.waitAndResume === "boolean") merged.waitAndResume = layer.waitAndResume;
		if (isPositive(layer.maxRotationsPerRun)) merged.maxRotationsPerRun = layer.maxRotationsPerRun;
		if (typeof layer.resume === "string" && RESUME_POLICIES.includes(layer.resume)) merged.resume = layer.resume;
		if (isPositive(layer.manualOverrideGraceMs)) merged.manualOverrideGraceMs = layer.manualOverrideGraceMs;
		if (isPositive(layer.periodicFloorMs)) merged.periodicFloorMs = layer.periodicFloorMs;
		if (typeof layer.recordUnmatched === "boolean") merged.recordUnmatched = layer.recordUnmatched;
		if (layer.defaultCooldownMs) {
			if (isPositive(layer.defaultCooldownMs.transient)) {
				merged.defaultCooldownMs.transient = layer.defaultCooldownMs.transient;
			}
			if (isPositive(layer.defaultCooldownMs.hardQuota)) {
				merged.defaultCooldownMs.hardQuota = layer.defaultCooldownMs.hardQuota;
			}
		}
		if (layer.classify) {
			// Both lists reach `new RegExp`, so anything that is not a string is dropped
			// here rather than defended against at every use.
			if (Array.isArray(layer.classify.hardQuota)) merged.classify.hardQuota = layer.classify.hardQuota.filter(isString);
			if (Array.isArray(layer.classify.transient)) merged.classify.transient = layer.classify.transient.filter(isString);
		}
	}
	return merged;
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function isPositive(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}
