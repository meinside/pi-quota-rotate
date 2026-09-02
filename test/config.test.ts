import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULTS, ENV_STATE_DIR, loadConfig, mergeConfig, stateDir } from "../src/config.ts";

function withTempDirs(body: (agentDir: string, cwd: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "quota-rotate-config-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project", ".pi");
	try {
		writeFileSync(join(root, ".keep"), "");
		body(agentDir, cwd);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test("an absent config file yields the defaults", () => {
	withTempDirs((agentDir, cwd) => {
		const config = loadConfig({ agentDir, cwd, configDirName: ".pi", projectTrusted: true });
		assert.deepEqual(config, DEFAULTS);
	});
});

test("the config file is accepted bare or under a quotaRotate key", () => {
	assert.deepEqual(mergeConfig({ chain: ["a/b"] }).chain, ["a/b"]);

	withTempDirs((agentDir) => {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "quota-rotate.json"), JSON.stringify({ quotaRotate: { chain: ["x/y"] } }));

		const config = loadConfig({ agentDir, cwd: agentDir, configDirName: ".pi", projectTrusted: false });
		assert.deepEqual(config.chain, ["x/y"]);
	});
});

test("malformed values are ignored rather than accepted", () => {
	const config = mergeConfig({
		enabled: "yes" as never,
		chain: ["ok/model", 42 as never],
		maxRotationsPerRun: -1,
		manualOverrideGraceMs: 0,
		resume: "sometimes" as never,
		defaultCooldownMs: { transient: 0, hardQuota: 1000 },
	});

	assert.equal(config.enabled, DEFAULTS.enabled);
	assert.deepEqual(config.chain, ["ok/model"]);
	assert.equal(config.maxRotationsPerRun, DEFAULTS.maxRotationsPerRun);
	assert.equal(config.manualOverrideGraceMs, DEFAULTS.manualOverrideGraceMs);
	assert.equal(config.resume, DEFAULTS.resume);
	assert.equal(config.defaultCooldownMs.transient, DEFAULTS.defaultCooldownMs.transient);
	assert.equal(config.defaultCooldownMs.hardQuota, 1000);
});

test("only string patterns survive the merge, because every one of them reaches new RegExp", () => {
	const config = mergeConfig({
		classify: { hardQuota: ["BudgetDepleted", null as never, 7 as never], transient: [{} as never] },
	});

	assert.deepEqual(config.classify.hardQuota, ["BudgetDepleted"]);
	assert.deepEqual(config.classify.transient, []);
});

test("the resume policy defaults to continuing and accepts the documented values", () => {
	assert.equal(DEFAULTS.resume, "always");
	for (const policy of ["always", "ask", "unless-tools-ran", "never"] as const) {
		assert.equal(mergeConfig({ resume: policy }).resume, policy);
	}
});

test("a broken config file does not disable the extension", () => {
	withTempDirs((agentDir) => {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "quota-rotate.json"), "{ not json");

		assert.deepEqual(loadConfig({ agentDir, cwd: agentDir, configDirName: ".pi", projectTrusted: false }), DEFAULTS);
	});
});

test("later layers win, and untrusted project files never become a layer", () => {
	const merged = mergeConfig({ chain: ["a/1"], waitAndResume: false }, { chain: ["b/1"], waitAndResume: true });
	assert.deepEqual(merged.chain, ["b/1"]);
	assert.equal(merged.waitAndResume, true);

	withTempDirs((agentDir, cwd) => {
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		writeFileSync(join(agentDir, "quota-rotate.json"), JSON.stringify({ chain: ["global/model"] }));
		writeFileSync(join(cwd, "quota-rotate.json"), JSON.stringify({ chain: ["project/model"] }));

		const projectRoot = join(cwd, "..");
		assert.deepEqual(
			loadConfig({ agentDir, cwd: projectRoot, configDirName: ".pi", projectTrusted: false }).chain,
			["global/model"],
		);
		assert.deepEqual(
			loadConfig({ agentDir, cwd: projectRoot, configDirName: ".pi", projectTrusted: true }).chain,
			["project/model"],
		);
	});
});

test("the state directory follows the agent directory unless overridden", () => {
	const previous = process.env[ENV_STATE_DIR];
	try {
		delete process.env[ENV_STATE_DIR];
		assert.equal(stateDir("/tmp/agent"), join("/tmp/agent", "quota-rotate"));

		process.env[ENV_STATE_DIR] = "/var/state/quota";
		assert.equal(stateDir("/tmp/agent"), "/var/state/quota");
	} finally {
		if (previous === undefined) delete process.env[ENV_STATE_DIR];
		else process.env[ENV_STATE_DIR] = previous;
	}
});
