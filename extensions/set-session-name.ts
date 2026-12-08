// set-session-name extension.
//
// One job: register the set_session_name tool so the share-nostr skill can
// set the Pi session name from prose. The session name is the Nostr topic.
// This extension never touches the relay or DMs.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "set_session_name",
		label: "Set Session Name",
		description:
			"Set the display name of this Pi session. The share-nostr skill uses this to set the topic from prose. The name becomes the Nostr contact name in Damus.",
		parameters: Type.Object({
			name: Type.String({ description: "The new session name. A short topic name." }),
		}),
		async execute(_toolCallId, params) {
			const name = params.name.trim();
			if (name === "" || /[\n\r\t]/.test(name)) {
				return {
					content: [{ type: "text", text: "The session name must not be empty and must not contain newlines or tabs." }],
					details: {},
				};
			}
			pi.setSessionName(name);
			return {
				content: [{ type: "text", text: `Session name set to: ${name}` }],
				details: {},
			};
		},
	});
}