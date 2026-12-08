// reload-runtime extension.
//
// One job: let the conversation reload Pi's runtime — extensions, skills,
// prompts, themes, and context files — from disk. The reload_runtime tool
// records the request and ends the run; agent_settled then dispatches the
// /reload-runtime command, because Pi cannot reload while the agent is
// running. The nostr DM extension reconnects on its own after a reload. Do
// not reload while a phone reply is in flight: the reload drops it.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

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
}