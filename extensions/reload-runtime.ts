// reload-runtime extension.
//
// One job: let the conversation reload Pi's runtime — extensions, skills,
// prompts, themes, and context files — from disk. The reload_runtime tool
// records the request and ends the run; agent_settled then dispatches the
// /reload-runtime command, because Pi cannot reload while the agent is
// running. The nostr DM extension reconnects on its own after a reload. Do
// not reload while a phone reply is in flight: the reload drops it.
//
// Reload-all: this session also watches ~/.config/pi-nostr/reload-all. When
// make install bumps that file's mtime, every running session reloads
// itself, so a fleet-wide update needs no per-window action. A session that
// is busy retries once the run settles; a session that starts after the
// bump records the new mtime and does not reload twice for it.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The reload-all trigger file. make install bumps this file's mtime; every
// running Pi session watches it and reloads itself when it changes, so the
// whole fleet picks up new extensions, skills, prompts, themes, and context
// files without anyone touching each window. The file is a shared trigger:
// each session remembers the mtime it last acted on, so one bump reloads
// every session exactly once.
const RELOAD_TRIGGER = path.join(os.homedir(), ".config", "pi-nostr", "reload-all");
const WATCH_POLL_MS = 2_000;

export default function (pi: ExtensionAPI) {
	// Command entrypoint for reload. Treat reload as terminal for this handler.
	pi.registerCommand("reload-runtime", {
		description: "Reload extensions, skills, prompts, themes, and context files",
		handler: async (_args, ctx) => {
			await ctx.reload();
			return;
		},
	});

	// Tools do not receive ExtensionCommandContext, so they cannot call
	// ctx.reload() directly. The tool records the request and ends the run;
	// agent_settled then dispatches the command above.
	let reloadRequested = false;

	pi.registerTool({
		name: "reload_runtime",
		label: "Reload Runtime",
		description:
			"Reload extensions, skills, prompts, themes, and context files from disk. Use after installing updated nostr-path code (extension, publisher binary, skill). Do not call while a phone reply is in flight: the reload drops it.",
		parameters: Type.Object({}),
		async execute() {
			reloadRequested = true;
			return {
				content: [{ type: "text", text: "Reload requested. Pi reloads after this response." }],
				details: {},
				terminate: true,
			};
		},
	});

	pi.on("agent_settled", () => {
		if (!reloadRequested) return;
		reloadRequested = false;
		// Sent from agent_settled, the command runs after every settled handler
		// finishes, while the agent is idle. expandPromptTemplates dispatches
		// the text as a command, not as model input.
		pi.sendUserMessage("/reload-runtime", { expandPromptTemplates: true });
	});

	// Reload-all: watch the trigger file and reload this session when its
	// mtime changes. The reload command refuses to run while the agent is
	// streaming, so the dispatch retries from agent_settled once idle.
	let lastSeenMtime = 0;
	let watchTimer: ReturnType<typeof setInterval> | null = null;
	let reloadQueued = false; // a /reload-runtime dispatch is in flight

	const triggerMtime = (): number => {
		try {
			return fs.statSync(RELOAD_TRIGGER).mtimeMs;
		} catch {
			return 0; // no trigger file yet
		}
	};

	const dispatch = () => {
		reloadQueued = true;
		pi.sendUserMessage("/reload-runtime", { expandPromptTemplates: true });
	};

	// Reload when the trigger moved and no reload is already in flight. After
	// a successful reload, session_start re-records lastSeenMtime, which is
	// what stops the loop.
	const checkTrigger = () => {
		if (reloadQueued) return;
		const mtime = triggerMtime();
		if (mtime === 0 || mtime === lastSeenMtime) return;
		dispatch();
	};

	pi.on("session_start", () => {
		// Record the current mtime so a session that starts after a bump does
		// not reload again for it; the reload that started this session already
		// saw the new files.
		lastSeenMtime = triggerMtime();
		reloadQueued = false;
		if (!watchTimer) {
			watchTimer = setInterval(checkTrigger, WATCH_POLL_MS);
		}
	});

	pi.on("agent_settled", () => {
		// The run settled. A dispatch sent while the agent was busy was
		// refused ("wait for the current response to finish"); clear the
		// in-flight flag unconditionally so checkTrigger retries now that the
		// agent is idle. If the reload landed, session_start already cleared
		// the flag and re-recorded the mtime, so nothing dispatches twice.
		reloadQueued = false;
		checkTrigger();
	});

	pi.on("session_shutdown", () => {
		if (watchTimer) {
			clearInterval(watchTimer);
			watchTimer = null;
		}
		reloadQueued = false;
	});
}