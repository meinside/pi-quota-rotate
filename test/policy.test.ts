import assert from "node:assert/strict";
import { test } from "node:test";
import { isMutatingTool, resumeAction, resumeInstruction } from "../src/policy.ts";

test("pi's read-only tools are the only ones without side effects", () => {
	for (const tool of ["read", "grep", "find", "ls"]) {
		assert.equal(isMutatingTool(tool), false, tool);
	}
	for (const tool of ["bash", "powershell", "edit", "write"]) {
		assert.equal(isMutatingTool(tool), true, tool);
	}
});

test("tools of unknown origin count as mutating", () => {
	for (const tool of ["magpi_fetch", "mcporter", "subagent", "some_mcp_tool"]) {
		assert.equal(isMutatingTool(tool), true, tool);
	}
});

test("without side effects every policy but never continues", () => {
	assert.equal(resumeAction("always", false), "resume");
	assert.equal(resumeAction("ask", false), "resume");
	assert.equal(resumeAction("unless-tools-ran", false), "resume");
	assert.equal(resumeAction("never", false), "hold");
});

test("after side effects each policy differs", () => {
	assert.equal(resumeAction("always", true), "resume");
	assert.equal(resumeAction("ask", true), "ask");
	assert.equal(resumeAction("unless-tools-ran", true), "hold");
	assert.equal(resumeAction("never", true), "hold");
});

test("the resume instruction names both models and forbids repeating work", () => {
	const text = resumeInstruction("google/gemini-2.5-flash", "groq/llama-3.3-70b");
	assert.match(text, /google\/gemini-2\.5-flash/);
	assert.match(text, /groq\/llama-3\.3-70b/);
	assert.match(text, /already been completed/);
	assert.match(text, /Never re-run/);
});
