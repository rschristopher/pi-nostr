// relay-delivery-check.cjs — live checks against the local relay for the
// nostr path doctor. Two questions: does the relay answer at all, and is any
// topic holding DM wraps that the extension never delivered? It needs the
// installed extension's nostr-tools, which it loads from there. Exit 0 when
// the relay answered, even if wraps are waiting; nonzero only when the relay
// itself is unreachable. Output lines are parsed by nostr-path-doctor.sh.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createRequire } = require("module");

const configDir = process.env.PI_NOSTR_HOME || path.join(os.homedir(), ".config", "pi-nostr");
const extDir = path.join(os.homedir(), ".pi", "agent", "extensions", "nostr-dm-topic-sync");
const req = createRequire(path.join(extDir, "index.ts"));
const { getPublicKey, Relay } = req("nostr-tools");

function topicDirName(topic) {
  // Mirrors topicDirName in the extension and internal/publishtopic.
  let safe = topic.replace(/[\/\\\u0000-\u001f\u007f]/g, "-");
  safe = safe.replace(/^[. ]+|[. ]+$/g, "");
  return safe === "" ? "topic" : safe;
}

async function main() {
  const file = JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8"));
  const relay = new Relay(file.relay);
  await relay.connect();

  const topicsDir = path.join(configDir, "topics");
  const topics = fs.existsSync(topicsDir)
    ? fs.readdirSync(topicsDir).filter((name) => fs.existsSync(path.join(topicsDir, name, "key")))
    : [];

  let problems = 0;
  for (const topic of topics) {
    const secret = fs.readFileSync(path.join(topicsDir, topic, "key"), "utf8").trim();
    const topicPub = getPublicKey(Uint8Array.from(Buffer.from(secret, "hex")));
    const seenPath = path.join(topicsDir, topic, "seen-messages");
    const seen = new Set(
      fs.existsSync(seenPath)
        ? fs.readFileSync(seenPath, "utf8").split("\n").map((l) => l.trim()).filter(Boolean)
        : [],
    );
    const wraps = [];
    await new Promise((resolve) => {
      const sub = relay.subscribe([{ kinds: [1059], "#p": [topicPub] }], {
        onevent: (event) => wraps.push(event),
        eose: () => { sub.close(); resolve(); },
      });
      setTimeout(() => { sub.close(); resolve(); }, 3000);
    });
    const unseen = wraps.filter((event) => !seen.has(event.id));
    console.log(`topic ${topicDirName(topic)}: ${unseen.length} undelivered wrap(s)`);
    problems += unseen.length;
  }
  console.log(`relay reachable: yes (${file.relay})`);
  relay.close();
  process.exit(0);
}

main().catch((err) => {
  console.log(`relay reachable: no (${String(err && err.message ? err.message : err)})`);
  process.exit(1);
});