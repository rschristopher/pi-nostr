// nostr-dm-topic-sync extension.
//
// One job: sync the Nostr DMs of one topic. The topic is this session's Pi
// session name. Inbound: gift wraps addressed to the topic are filtered by a
// per-topic seen-message id file, decrypted, sorted by their real (inner)
// timestamp, and delivered one at a time as pi.sendUserMessage("[via mobile]
// ...") when Pi is idle; each is marked seen as it is handled. Outbound: the
// assistant text of a run this extension started from a phone message is
// published back to the same conversation on agent_settled. While that run
// works, the topic's kind 0 profile carries an hourglass photo; the topic's
// own photo (profile.json) returns when the reply is out.
//
// The relay's `since` filter is deliberately NOT used: NIP-17 gift wraps carry
// a randomized outer created_at that is neither accurate nor in message order,
// so "newer than" cannot be decided on the relay. Newness is decided here, by
// the seen-id file. Per-topic state lives in ~/.config/pi-nostr/topics/<topic>/:
// key (the topic bot secret) and seen-messages (the set of handled wrap ids).

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Relay } from "nostr-tools/relay";
import { getPublicKey, finalizeEvent, generateSecretKey } from "nostr-tools";
import type { Event } from "nostr-tools";
import { createRumor, createSeal, unwrapEvent } from "nostr-tools/nip59";
import { encrypt, getConversationKey } from "nostr-tools/nip44";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const PREFIX = "[via mobile] ";

// CONTROL_WORDS are the phone command words, in one place so every consumer
// agrees on what is a command: the input hook translates them, and onevent
// must NOT flip the hourglass for them (a command owes no model reply, so a
// command must never light the "reply on the way" photo).
const CONTROL_WORDS = new Set([
  "help",
  "compact",
  "reload",
  "status",
  "stop",
  "clear",
  "reset",
  "restart",
  "archive",
  "restore",
]);
// WORKING_PHOTO_URL is the hourglass photo shown while a reply is pending.
// The topic's own photo, from profile.json, returns when the reply is out.
const WORKING_PHOTO_URL = "https://github.githubassets.com/images/icons/emoji/unicode/23f3.png";
const RECONNECT_MS = 10_000;
const WATCH_DEBOUNCE_MS = 500;

// Debug logging. Set DEBUG to false once the loop is confirmed working and
// the debug lines should stop. Lines go only to debug.log, never the pane.
const DEBUG = true;

// LOG_MAX_BYTES is the size at which debug.log is rotated: it gets tar-gzipped
// into debug.log.tar.gz and a fresh debug.log is started. LOG_ARCHIVE is the
// one archive name; every rotation overwrites it, so only a single rotated copy
// is ever kept.
const LOG_MAX_BYTES = 1_000_000;
const LOG_ARCHIVE = "debug.log.tar.gz";

// logTopic tags every debug line with the current session name (topic), so
// lines from the different sessions that share debug.log can be told apart.
let logTopic: string | null = null;

// currentTopic resolves the session's topic at log time, so no debug line is
// ever untagged: the module-level logTopic first, then the live context's
// session name. Only a process that never had a session at all logs [?].
let currentCtx: { getSessionName(): string } | null = null;

function currentTopic(): string {
  if (logTopic) return logTopic;
  try {
    const name = currentCtx ? currentCtx.getSessionName() : "";
    return name ? name : "?";
  } catch {
    return "?";
  }
}

function debug(...parts: unknown[]): void {
  if (!DEBUG) return;
  const line = `${new Date().toISOString()} [${currentTopic()}] ${parts
    .map((p) => (typeof p === "string" ? p : JSON.stringify(p)))
    .join(" ")}`;
  try {
    const logPath = path.join(configDir(), "debug.log");
    rotateLogIfNeeded(logPath);
    fs.appendFileSync(logPath, line + "\n");
  } catch {
    /* a debug log must never break the extension */
  }
}

// rotateLogIfNeeded tar-gzips debug.log into debug.log.tar.gz once it reaches
// LOG_MAX_BYTES, replacing any existing archive, then truncates it to start a
// fresh file. Best-effort: if tar fails the log is left untouched rather than
// lost, and a concurrent append during a rotation may be dropped. Never throws.
function rotateLogIfNeeded(logPath: string): void {
  try {
    if (fs.statSync(logPath).size < LOG_MAX_BYTES) return;
    const dir = path.dirname(logPath);
    const result = spawnSync(
      "tar",
      ["czf", path.join(dir, LOG_ARCHIVE), "-C", dir, path.basename(logPath)],
      { stdio: "ignore" },
    );
    if (result.status !== 0) return; // tar failed: keep the log rather than lose it
    fs.truncateSync(logPath, 0);
  } catch {
    /* rotation is best-effort and must never break the extension */
  }
}

function configDir(): string {
  const home = process.env.PI_NOSTR_HOME;
  if (home) return home;
  return path.join(os.homedir(), ".config", "pi-nostr");
}

// topicDirName mirrors topicDirName in internal/publishtopic (Go): the topic
// becomes a safe directory name under topics/. Both sides must stay identical.
function topicDirName(topic: string): string {
  let safe = topic.replace(/[\/\\\u0000-\u001f\u007f]/g, "-");
  safe = safe.replace(/^[. ]+|[. ]+$/g, "");
  return safe === "" ? "topic" : safe;
}

interface TopicState {
  topic: string;
  dir: string;
  secret: Uint8Array;
  topicPubkey: string;
  userPubkey: string;
}

function readConfig(): { relay: string; userPubkey: string } | null {
  try {
    const raw = fs.readFileSync(path.join(configDir(), "config.json"), "utf8");
    const file = JSON.parse(raw);
    if (typeof file.relay !== "string" || typeof file.userPubkey !== "string") return null;
    return { relay: file.relay, userPubkey: file.userPubkey.toLowerCase() };
  } catch {
    return null;
  }
}

function readTopicSecret(dir: string): Uint8Array | null {
  try {
    const raw = fs.readFileSync(path.join(dir, "key"), "utf8").trim();
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) return null;
    return new Uint8Array(Buffer.from(raw, "hex"));
  } catch {
    return null;
  }
}

// The seen-messages file is a plain set of gift-wrap event ids, one per line.
// A wrap whose id is here has already been handled and is skipped without
// decrypting. Mode 600, like the topic key.
function seenMessagesPath(dir: string): string {
  return path.join(dir, "seen-messages");
}

function readSeenMessages(dir: string): Set<string> {
  try {
    const raw = fs.readFileSync(seenMessagesPath(dir), "utf8");
    return new Set(raw.split("\n").map((line) => line.trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

function writeSeenMessages(dir: string, seen: Set<string>): void {
  const body = [...seen].join("\n") + (seen.size > 0 ? "\n" : "");
  fs.writeFileSync(seenMessagesPath(dir), body, { mode: 0o600 });
}

function appendSeenMessage(dir: string, id: string): void {
  try {
    fs.appendFileSync(seenMessagesPath(dir), id + "\n", { mode: 0o600 });
  } catch {
    /* the seen log must never break the extension */
  }
}

// readDirectMessage turns one pushed gift wrap into a pending message. It
// performs every check this extension makes and owns all of the NIP-17
// details: unwrap with the topic secret, verify the seal, require the sender
// to be the user's key, and require a text DM (kind 14) with no extra
// recipient. Returns null for anything that fails. The id is the gift wrap's
// own id, readable without decrypting, and the timestamp is the message's real
// (inner) created_at, used only for ordering.
function readDirectMessage(event: Event, state: TopicState): { id: string; text: string; timestamp: number } | null {
  let rumor;
  try {
    rumor = unwrapEvent(event, state.secret);
  } catch (err) {
    debug("readDirectMessage: unwrap failed", String(err));
    return null;
  }
  if (rumor.pubkey !== state.userPubkey) {
    debug("readDirectMessage: reject, sender is not the user");
    return null;
  }
  if (rumor.kind !== 14) {
    debug("readDirectMessage: reject, kind is", rumor.kind);
    return null;
  }
  for (const tag of rumor.tags) {
    if (tag[0] === "p" && tag[1] !== state.topicPubkey) {
      debug("readDirectMessage: reject, extra recipient");
      return null;
    }
  }
  debug("readDirectMessage: accept", JSON.stringify(rumor.content).slice(0, 60), "real time", rumor.created_at);
  return { id: event.id, text: rumor.content, timestamp: rumor.created_at };
}

// wrapWithThread builds the NIP-17 gift wrap by hand instead of calling
// wrapEvent, because wrapEvent hardcodes the tag list. The relay's retention
// groups a recipient's wraps into DM threads by a visible "t" tag naming the
// topic, and prunes per thread, so no thread is ever pruned empty. The tag
// sits on the outer wrap, outside the seal: the recipient decrypts the rumor
// exactly as before and ignores the tag. The throwaway signing key and the
// randomized past timestamp match what wrapEvent does.
function wrapWithThread(text: string, state: TopicState): Event {
  const rumor = createRumor(
    { kind: 14, content: text, tags: [["p", state.userPubkey]] },
    state.secret,
  );
  const seal = createSeal(rumor, state.secret, state.userPubkey);
  const randomKey = generateSecretKey();
  return finalizeEvent(
    {
      kind: 1059,
      content: encrypt(JSON.stringify(seal), getConversationKey(randomKey, state.userPubkey)),
      created_at: Math.round(Date.now() / 1000 - Math.random() * 172800),
      tags: [["p", state.userPubkey], ["t", state.topic]],
    },
    randomKey,
  );
}

// sendDirectMessage publishes one text message to the user's key as a NIP-17
// DM from the topic key, tagged with the topic so retention keeps the thread
// alive. All wrapping details live here.
async function sendDirectMessage(relay: Relay, text: string, state: TopicState): Promise<void> {
  debug("sendDirectMessage: publishing", JSON.stringify(text).slice(0, 60));
  const wrap = wrapWithThread(text, state);
  await relay.publish(wrap);
}

// defaultPhoto reads the topic's own photo from profile.json. No file or no
// picture means no photo: Damus shows its default avatar.
function defaultPhoto(state: TopicState): string | undefined {
  try {
    const raw = fs.readFileSync(path.join(state.dir, "profile.json"), "utf8");
    const parsed = JSON.parse(raw) as { picture?: unknown };
    if (typeof parsed.picture === "string" && parsed.picture !== "") return parsed.picture;
  } catch {
    /* no profile.json: the topic has no photo of its own */
  }
  return undefined;
}

// setPhoto republishes the topic's kind 0 profile with one photo. The relay
// keeps only the newest kind 0 per pubkey and Damus refetches it, so the
// contact photo on the phone changes. A failed photo publish is cosmetic and
// never breaks the DM flow; callers catch and log.
async function setPhoto(relay: Relay, state: TopicState, picture: string | undefined): Promise<void> {
  const content: Record<string, string> = { name: state.topic, display_name: state.topic };
  if (picture) content.picture = picture;
  const event = finalizeEvent(
    {
      kind: 0,
      created_at: Math.floor(Date.now() / 1000),
      content: JSON.stringify(content),
      tags: [],
    },
    state.secret,
  );
  await relay.publish(event);
}

interface PendingMessage {
  id: string;
  text: string;
  timestamp: number;
}

interface Sync {
  relay: Relay;
  state: TopicState;
  seen: Set<string>;
  // New messages collected while the initial history is still loading, sorted
  // by real timestamp before they enter the queue.
  historyBuffer: PendingMessage[];
  loadingHistory: boolean;
  // True on the very first connect, when there is no seen file yet: existing
  // wraps are recorded as seen and NOT delivered, so a fresh install does not
  // replay the whole thread.
  seeding: boolean;
  // FIFO of messages waiting to be delivered, in order.
  queue: PendingMessage[];
  // True while the hourglass photo should be showing: from the moment a
  // phone message is queued until the run that answers the queue settles.
  hourglass: boolean;
  phoneRunActive: boolean;
  phoneRunTexts: string[];
  // The errorMessage of a failed model call in this phone run, when the run
  // ended without assistant text. Published to the phone as the reason.
  phoneRunError: string | null;
}

let sync: Sync | null = null;
// pendingPhoneRun survives a reconnect: when the relay restarts mid phone-run,
// connect() rebuilds the sync from scratch, so the in-flight reply lives here
// until the next connect for the same topic restores it. settled is true when
// the run ended while the relay was down; those texts are published as soon
// as a connection is back.
let pendingPhoneRun: {
  dir: string;
  phoneRunTexts: string[];
  phoneRunError?: string;
  queue: PendingMessage[];
  settled: boolean;
} | null = null;
let watcher: fs.FSWatcher | null = null;
let watchTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
// thinkingTail holds the last few non-empty lines of the streaming assistant
// output — thinking blocks and text blocks alike — captured from
// message_update events. The status command reads it to show what the running
// turn is saying, completely deterministically: no model call, no pane
// scraping, just the captured tail. It is only replaced when an update
// actually carries output; a tool-call-only update keeps the previous tail
// instead of wiping it, so status mid-tool-run still shows the last words
// the turn said. activeTool holds the tool name the turn is working on right
// now: the streaming toolCall block names it while its arguments stream, and
// tool_execution_start confirms it; completedToolCalls keeps a finished call
// from re-setting the name on later updates, because the streaming message
// still carries the finished block. Both are cleared on session_shutdown.
const THINKING_TAIL_LINES = 6;
let thinkingTail: string[] = [];
let activeTool: string | null = null;
const completedToolCalls = new Set<string>();

// HELP_TEXT lists every phone command in two sections: the agent commands,
// each with its slash twin, and the mobile-only commands, which have no slash
// twin because they answer from the relay subscription instead of going
// through the agent. Module scope so the subscription handler can use it.
const HELP_TEXT =
  "Agent commands (one word, case-insensitive; each has a slash twin):\n" +
  "archive - archive this topic (profile, allowlist, move dir) (/archive)\n" +
  "clear / reset - delete this session, start a fresh one (/clear)\n" +
  "compact - compact the context (/compact)\n" +
  "help - list these commands (/help)\n" +
  "reload - reload extensions and skills (/reload-runtime)\n" +
  "restart - restart all Pi sessions (/restart)\n" +
  "restore - restore tmux windows for the active topics (/restore)\n" +
  "\nMobile-only commands (no slash twin):\n" +
  "status - report idle or running, plus the last lines of thinking\n" +
  "stop - interrupt the running turn immediately, like Esc";

// notifyPhone sends one text to the phone over the relay, outbound only, so
// it can never re-enter the agent. It reads the module-level sync, which the
// connect function keeps current, and swallows send failures: a missed
// confirmation is better than a crashed subscription handler.
async function notifyPhone(text: string): Promise<void> {
  const s = sync;
  if (!s) return;
  try {
    await sendDirectMessage(s.relay, text, s.state);
  } catch (err) {
    debug("notifyPhone: send failed", String(err));
  }
}

// statusReport builds the status reply from the live session state: idle or
// running, the queued-message count, and the captured thinking tail. It is
// pure string building over in-memory state, so it can be called from the
// relay subscription at any moment, even mid-run.
function statusReport(): string {
  const running = latestCtx ? !latestCtx.isIdle() : false;
  const queued = sync ? sync.queue.length : 0;
  let report = running ? "Status: running." : "Status: idle.";
  if (queued > 0) {
    report += ` ${queued} message(s) queued.`;
  }
  if (activeTool) {
    report += `\nRunning: ${activeTool}.`;
  }
  if (running && thinkingTail.length > 0) {
    report += "\nLast thinking:\n" + thinkingTail.join("\n");
  } else if (running && !activeTool) {
    report += " No thinking text captured yet.";
  }
  return report;
}

let latestCtx: {
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  isStreaming: boolean;
  compact(options?: {
    customInstructions?: string;
    onComplete?: (result: unknown) => void;
    onError?: (error: Error) => void;
  }): void;
  newSession(options?: {
    withSession?: (replacement: ReplacementCtx) => Promise<void>;
  }): Promise<{ cancelled: boolean }>;
} | null = null;
let generation = 0;

// The context handed to newSession's withSession callback after the switch.
// It is the new session's command context, so it can send the phone the
// confirmation once the new session is live.
type ReplacementCtx = {
  setSessionName?(name: string): void;
  sendUserMessage(
    content: string,
    options?: { deliverAs?: "steer" | "followUp" },
  ): Promise<void>;
};

function teardown(): void {
  generation++;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (watchTimer) {
    clearTimeout(watchTimer);
    watchTimer = null;
  }
  if (sync) {
    sync.relay.close();
    sync = null;
  }
}

// connect wires one live subscription for the topic. It fetches every gift
// wrap addressed to the topic (no `since`), skips ids in the seen file, and
// queues the rest. If the mailbox pushes while we are connected, those arrive
// through the same handler. If the relay is unreachable, the connection is
// retried after RECONNECT_MS.
async function connect(pi: ExtensionAPI): Promise<void> {
  const prev = sync;
  if (prev && prev.phoneRunActive) {
    pendingPhoneRun = {
      dir: prev.state.dir,
      phoneRunTexts: prev.phoneRunTexts,
      phoneRunError: prev.phoneRunError ?? undefined,
      queue: prev.queue,
      settled: false,
    };
  }
  teardown();
  watchTopicsDir(pi);
  const gen = ++generation;
  const topic = pi.getSessionName();
  logTopic = topic;
  debug("connect: session name is", topic === null ? "(none)" : JSON.stringify(topic));
  if (!topic) {
    // No session name yet. This happens right after a clear context: the new
    // session's session_start fires before its name is written. Re-check a few
    // times so the connection lands as soon as the name appears, instead of
    // sitting disconnected. Each check is idempotent and stops once a name is
    // found or the generation changes (a newer connect superseded this one).
    const nameRetry = (attempt: number): void => {
      if (gen !== generation) return;
      const now = pi.getSessionName();
      if (now) {
        debug("connect: name appeared on retry", JSON.stringify(now));
        void connect(pi);
        return;
      }
      if (attempt < 6) {
        setTimeout(() => nameRetry(attempt + 1), 500);
      } else {
        debug("connect: giving up waiting for a session name");
      }
    };
    setTimeout(() => nameRetry(1), 500);
    return;
  }
  const config = readConfig();
  if (!config) {
    debug("connect: no usable config");
    return;
  }
  const dir = path.join(configDir(), "topics", topicDirName(topic));
  const secret = readTopicSecret(dir);
  if (!secret) {
    debug("connect: no topic key at", dir);
    return;
  }

  const state: TopicState = {
    topic,
    dir,
    secret,
    topicPubkey: getPublicKey(secret),
    userPubkey: config.userPubkey,
  };

  let relay: Relay;
  try {
    relay = new Relay(config.relay);
    await relay.connect();
  } catch (err) {
    debug("connect: relay connect failed", String(err));
    if (gen === generation) scheduleRetry(pi);
    return;
  }
  // A newer connect or a shutdown happened while connecting.
  if (gen !== generation) {
    relay.close();
    return;
  }
  relay.onclose = () => {
    if (gen === generation) scheduleRetry(pi);
  };

  const seeding = !fs.existsSync(seenMessagesPath(dir));
  const seen = readSeenMessages(dir);
  debug("connect:", seeding ? "no seen file, seeding it" : "loaded seen file with", seen.size, "id(s)");

  sync = {
    relay,
    state,
    seen,
    historyBuffer: [],
    loadingHistory: true,
    seeding,
    queue: [],
    hourglass: false,
    phoneRunActive: false,
    phoneRunTexts: [],
    phoneRunError: null,
  };

  // Restore a phone run that was in flight when the relay dropped.
  if (pendingPhoneRun && pendingPhoneRun.dir === state.dir) {
    const carried = pendingPhoneRun;
    pendingPhoneRun = null;
    if (carried.settled) {
      // The run settled while the relay was down. Announce the gap first, so
      // a silent outage never looks like a healthy conversation, then publish
      // the reply that was waiting. On failure, keep it for the next connect.
      const texts = carried.phoneRunTexts;
      const body = texts.length > 0
        ? texts.join("\n\n")
        : carried.phoneRunError
          ? `agent error: ${carried.phoneRunError}`
          : "EOL";
      if (texts.length > 0 || carried.phoneRunError) {
        void (async () => {
          try {
            await sendDirectMessage(
              relay,
              "Back online. This reply waited while the relay was down.",
              state,
            );
            await sendDirectMessage(relay, body, state);
            await setPhoto(relay, state, defaultPhoto(state)).catch((err) =>
              debug("connect: photo restore failed", String(err)),
            );
            debug("connect: published the reply that settled while down");
          } catch (err) {
            debug("connect: publish of the down-run reply failed", String(err));
            pendingPhoneRun = carried;
          }
        })();
      }
    } else {
      sync.phoneRunActive = true;
      sync.phoneRunTexts = carried.phoneRunTexts;
      sync.phoneRunError = carried.phoneRunError ?? null;
      sync.queue = carried.queue;
      debug("connect: restored the in-flight phone run");
    }
  }

  // A clean connect with no phone run in flight means the thread owes nothing:
  // the photo must be the topic's own. This clears a stale hourglass left by
  // a crashed run or an older build; the relay keeps only the newest kind 0,
  // so one republish fixes the phone's view of the thread.
  if (!seeding && !sync.phoneRunActive && sync.queue.length === 0) {
    void setPhoto(relay, state, defaultPhoto(state)).catch((err) =>
      debug("connect: photo restore failed", String(err)),
    );
  }

  relay.subscribe([{ kinds: [1059], "#p": [state.topicPubkey] }], {
    onevent: (event) => {
      const s = sync;
      debug("onevent: got event", event.id.slice(0, 12));
      if (!s) return;
      if (s.seeding) {
        // First connect: record existing wraps as seen, deliver none.
        s.seen.add(event.id);
        return;
      }
      if (s.seen.has(event.id)) {
        debug("onevent: skip, already seen");
        // Self-heal: a reconnect re-delivers the whole inbox, so an hourglass
        // with no run in flight and nothing queued is stale — a leftover from
        // a crash or an older build. Restore the topic's own photo.
        if (s.hourglass && !s.phoneRunActive && s.queue.length === 0) {
          s.hourglass = false;
          void setPhoto(s.relay, s.state, defaultPhoto(s.state)).catch((err) =>
            debug("onevent: stale hourglass cleared", String(err)),
          );
        }
        return;
      }
      // A NEW phone message means a reply is owed. Show the hourglass the
      // moment it is queued, not when the run starts: the queue can wait
      // minutes behind a busy run, and a silent thread looks dead. Already
      // seen wraps are re-delivered on every reconnect and never reach here.
      const body = messageTextOf(event, s.state);
      const word = body ? commandWordOf(body) : "";

      // Phone commands are answered here, on the relay subscription, before
      // anything else — including the history-buffering branch below. The
      // input hook only fires once Pi processes the message, after the
      // current turn settles, so help, stop, and status sent mid-run would
      // otherwise wait their turn; and a command arriving during the initial
      // history load must never be buffered like a normal message. A command
      // owes no model reply, so it never lights the hourglass and never
      // enters the queue.
      if (word === "help") {
        s.seen.add(event.id);
        appendSeenMessage(s.state.dir, event.id);
        debug("onevent: help answered from the subscription");
        void notifyPhone(HELP_TEXT);
        return;
      }
      if (word === "stop") {
        // stop is the interrupt and must not wait: the input hook would only
        // run after the current turn settles, which is exactly when an
        // interrupt is useless. Abort here, the moment the wrap arrives.
        s.seen.add(event.id);
        appendSeenMessage(s.state.dir, event.id);
        debug("onevent: stop answered from the subscription");
        const wasRunning = latestCtx ? !latestCtx.isIdle() : false;
        if (latestCtx) {
          latestCtx.abort();
        }
        s.phoneRunActive = false;
        s.phoneRunTexts = [];
        s.phoneRunError = null;
        // An aborted turn owes no reply, so an hourglass with an empty queue
        // is stale the moment stop lands. Clear it here.
        if (s.hourglass && s.queue.length === 0) {
          s.hourglass = false;
          void setPhoto(s.relay, s.state, defaultPhoto(s.state)).catch((err) =>
            debug("onevent: stop cleared the hourglass", String(err)),
          );
        }
        void notifyPhone(wasRunning ? "Stopped the running turn." : "Already idle; nothing to stop.");
        return;
      }
      if (word === "status") {
        // status reads the live session state the moment the wrap arrives:
        // the input hook would report the state after the turn ended.
        s.seen.add(event.id);
        appendSeenMessage(s.state.dir, event.id);
        debug("onevent: status answered from the subscription");
        void notifyPhone(statusReport());
        return;
      }
      // Other control words (clear, compact, reload, restart, archive,
      // restore) keep going through the input hook: they replace or restart
      // the session and must be dispatched through Pi's command system. They
      // are not messages, so they never light the hourglass either.
      if (word && CONTROL_WORDS.has(word)) {
        debug("onevent: phone command, no hourglass");
      } else if (!s.hourglass) {
        s.hourglass = true;
        void setPhoto(s.relay, s.state, WORKING_PHOTO_URL).catch((err) =>
          debug("onevent: hourglass photo failed", String(err)),
        );
      }
      const message = readDirectMessage(event, s.state);
      if (!message) return;
      if (s.loadingHistory) {
        s.historyBuffer.push(message);
        debug("onevent: buffered new message", message.id.slice(0, 12));
      } else {
        s.queue.push(message);
        debug("onevent: queued live message", message.id.slice(0, 12));
        drain(pi);
      }
    },
    oneose: () => {
      const s = sync;
      if (!s) return;
      if (s.seeding) {
        // First connect: existing wraps were recorded as seen, none delivered.
        // The initial fetch is over, so loadingHistory must come off here too.
        // Leaving it on would buffer the next live message waiting for an EOSE
        // that never comes again, so the first message to a brand-new topic
        // would never be delivered.
        s.seeding = false;
        s.loadingHistory = false;
        writeSeenMessages(s.state.dir, s.seen);
        debug("oneose: seeded seen file with", s.seen.size, "existing id(s); delivering none");
        return;
      }
      s.loadingHistory = false;
      // Order the batch by real message time, oldest first.
      s.historyBuffer.sort((a, b) => a.timestamp - b.timestamp);
      debug("oneose: history loaded; queueing", s.historyBuffer.length, "new message(s) in real-time order");
      for (const message of s.historyBuffer) s.queue.push(message);
      s.historyBuffer = [];
      drain(pi);
    },
  });
}

function scheduleRetry(pi: ExtensionAPI): void {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void connect(pi);
  }, RECONNECT_MS);
}

// The topic key is written by publish-nostr-topic after the session is named.
// Watch the topics directory so a topic published mid-session connects
// without a restart. This is the only place the extension looks at the
// filesystem for changes.
function watchTopicsDir(pi: ExtensionAPI): void {
  if (watcher) return;
  const root = configDir();
  const topicsDir = path.join(root, "topics");
  const target = fs.existsSync(topicsDir) ? topicsDir : root;
  try {
    watcher = fs.watch(target, (_event, filename) => {
      if (target === root && filename !== "topics") return;
      if (watchTimer) clearTimeout(watchTimer);
      watchTimer = setTimeout(() => {
        watchTimer = null;
        void connect(pi);
      }, WATCH_DEBOUNCE_MS);
    });
    watcher.on("error", () => {
      /* a dead watcher is re-established by the next connect */
    });
  } catch {
    watcher = null;
  }
}

// messageTextOf returns the decrypted text of a gift wrap, or null when the
// wrap cannot be read. onevent uses it to tell a phone command from a real
// message before deciding whether the hourglass applies.
function messageTextOf(event: Event, state: TopicState): string | null {
  try {
    const rumor = unwrapEvent(event, state.secret);
    return typeof rumor.content === "string" ? rumor.content : null;
  } catch {
    return null;
  }
}

// commandWordOf strips the mobile prefix and lowercases, the same rule the
// input hook uses: the whole message must be exactly one command word.
function commandWordOf(text: string): string {
  const bare = text.trim().startsWith(PREFIX)
    ? text.trim().slice(PREFIX.length).trim()
    : text.trim();
  return bare.toLowerCase();
}

// drain delivers one queued message at a time, in order, and only when Pi is
// idle. Delivery marks the message seen, so a reconnect never re-processes it.
function drain(pi: ExtensionAPI): void {
  const s = sync;
  if (!s || s.queue.length === 0) return;
  const idle = latestCtx ? latestCtx.isIdle() : "no-ctx";
  const pending = latestCtx ? latestCtx.hasPendingMessages() : "no-ctx";
  debug("drain: queue", s.queue.length, "isIdle", idle, "hasPending", pending);
  if (!latestCtx || !latestCtx.isIdle() || latestCtx.hasPendingMessages()) return;
  const next = s.queue.shift();
  if (!next) return;
  s.seen.add(next.id);
  appendSeenMessage(s.state.dir, next.id);
  debug("drain: delivering", next.id.slice(0, 12), JSON.stringify(next.text).slice(0, 60));
  s.phoneRunActive = true;
  s.phoneRunTexts = [];
  // The hourglass is already showing from the moment the message was queued;
  // it stays up until the run that answers the queue settles. Nothing to do
  // here.
  // expandPromptTemplates stays off, so the text is literal.
  void pi.sendUserMessage(PREFIX + next.text);
}

// lastAssistantError returns the errorMessage of the last assistant message
// that has one and no text content, or null. These are failed model calls:
// the run ends with an empty assistant message explaining why.
function lastAssistantError(messages: unknown[]): string | null {
  let found: string | null = null;
  for (const msg of messages) {
    const m = msg as { role?: string; content?: unknown; errorMessage?: string };
    if (m.role !== "assistant" || typeof m.errorMessage !== "string") continue;
    const hasText =
      (typeof m.content === "string" && m.content.trim() !== "") ||
      (Array.isArray(m.content) &&
        m.content.some((b) => (b as { type?: string }).type === "text"));
    if (!hasText) found = m.errorMessage;
  }
  return found;
}

function assistantTexts(messages: unknown[]): string[] {
  const texts: string[] = [];
  for (const msg of messages) {
    const m = msg as { role?: string; content?: unknown };
    if (m.role !== "assistant") continue;
    if (typeof m.content === "string") {
      texts.push(m.content);
      continue;
    }
    if (Array.isArray(m.content)) {
      for (const block of m.content) {
        const b = block as { type?: string; text?: string };
        if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
      }
    }
  }
  return texts;
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    latestCtx = ctx;
    currentCtx = ctx;
    debug("hook: session_start");
    void connect(pi);
  });

  // One-word session controls from the phone. The input hook sees every
  // message before it reaches the model; a message that is EXACTLY one of
  // these words (case-insensitive, with or without the [via mobile] prefix)
  // becomes a session action instead of model input. Any other text - even a
  // sentence containing the word - is left alone, so a normal message can
  // never trigger a command.
  //
  // Loop safety: the hook translates each word into its slash command
  // (/clear, /restart, ...) and dispatches that. Slash-command text is never
  // a control word, so the hook cannot re-fire on a dispatch. Confirmations
  // go out as sendDirectMessage to the phone relay (outbound, never re-enters
  // the agent).
  // HELP_TEXT lives at module scope (see above): the relay subscription
  // answers help directly, and the input hook keeps a fallback for the TUI.

  // Every phone command has exactly one implementation. Most are slash
  // command handlers: the bare-word input hook translates the word into the
  // slash command and dispatches it through pi.sendUserMessage("/<name>"),
  // which Pi runs as an extension command even mid-run. Slash-command text
  // is never a control word, so the hook cannot re-fire on a dispatch.
  //
  // One exception: sendUserMessage dispatches EXTENSION-registered commands
  // only. A built-in like /compact exists only at the TUI layer, so its text
  // would fall through to the model as literal input. The compact word
  // therefore calls ctx.compact() directly - the same API the built-in runs -
  // and reports the outcome to the phone. Every control word answers the
  // phone, so a bare word is never silent.
  const scriptsDir = path.join(os.homedir(), ".pi", "agent", "skills", "share-nostr", "scripts");

  // launchScript hands a script to a detached shell and returns whether it
  // launched. Detached because these scripts outlive the session that started
  // them: restart kills every pi process, archive ends this connection.
  const launchScript = (script: string, ...args: string[]): boolean => {
    try {
      spawnSync("setsid", ["nohup", "sh", script, ...args], { detached: true, stdio: "ignore" });
      return true;
    } catch (err) {
      debug("script: launch failed", script, String(err));
      return false;
    }
  };

  // runWhenIdle runs fn once the agent settles, so a command that replaces
  // the session or aborts the run does not fight an in-flight turn. The phone
  // path intercepts before the run starts, so this is instant there; the TUI
  // path can arrive mid-run and waits. 300s cap: if a run never settles the
  // command is dropped rather than fired into a broken session.
  const runWhenIdle = (fn: () => void): void => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (!latestCtx || (latestCtx.isIdle() && !latestCtx.isStreaming && !latestCtx.hasPendingMessages())) {
        clearInterval(timer);
        fn();
        return;
      }
      if (Date.now() - started > 300_000) {
        clearInterval(timer);
        debug("command: run never settled; command dropped");
      }
    }, 1000);
  };

  pi.on("input", async (event, ctx) => {
    const text = event.text.trim();
    const bare = text.startsWith(PREFIX) ? text.slice(PREFIX.length).trim() : text;
    // Exact, single-word, case-insensitive match. The whole message must be
    // the command word; nothing more.
    const cmd = bare.toLowerCase();
    const s = sync;
    if (!s) return { action: "continue" };

    // Each control word below is a one-line translation into its slash
    // command, dispatched when the agent settles. The slash text is never a
    // control word, so the hook cannot re-fire on a dispatch. The command
    // handlers registered below do all of the actual work.
    //
    // help is the exception with no slash twin: its reply goes to the phone
    // and never back into the agent, and Pi has no built-in /help.
    //
    // compact and reload are the exceptions with no dispatchable slash twin:
    // sendUserMessage runs extension-registered commands only. /compact is a
    // TUI built-in and there is no built-in /reload at all (the installed
    // extension registers /reload-runtime), so dispatching that text would
    // reach the model as literal input. Both words are handled directly
    // below, and both answer the phone.
    const SLASH_COMMANDS: Record<string, string> = {
      clear: "/clear",
      reset: "/clear",
      restart: "/restart",
      archive: "/archive",
      restore: "/restore",
    };

    if (cmd === "help") {
      debug("input: phone help requested");
      s.phoneRunActive = false;
      s.phoneRunTexts = [];
      s.phoneRunError = null;
      void notifyPhone(HELP_TEXT);
      return { action: "handled" };
    }

    if (cmd === "compact") {
      // Compact through the session API, the same call the TUI's /compact
      // runs. The phone gets a receipt, then the outcome, so a compact is
      // never silent - and a context too full to answer gets told.
      debug("input: phone compact -> ctx.compact()");
      s.phoneRunActive = false;
      s.phoneRunTexts = [];
      s.phoneRunError = null;
      runWhenIdle(() => {
        const ctx = latestCtx;
        if (!ctx) {
          debug("command: compact has no session context");
          void notifyPhone("Error: no session context to compact. EOL");
          return;
        }
        void (async () => {
          await notifyPhone("Compacting context now.");
          ctx.compact({
            onComplete: () => {
              debug("command: compact completed");
              void notifyPhone("Context compacted.");
            },
            onError: (err) => {
              debug("command: compact failed", String(err));
              void notifyPhone(`Compact failed: ${err.message}. EOL`);
            },
          });
        })();
      });
      return { action: "handled" };
    }

    if (cmd === "reload") {
      // Dispatch the command that actually exists: /reload-runtime, the
      // extension command installed for this. The receipt goes out before
      // the dispatch, because the reload replaces this session and would
      // drop an in-flight publish.
      debug("input: phone reload -> /reload-runtime");
      s.phoneRunActive = false;
      s.phoneRunTexts = [];
      s.phoneRunError = null;
      runWhenIdle(() => {
        void (async () => {
          await notifyPhone("Reloading extensions and skills now.");
          void pi.sendUserMessage("/reload-runtime", { expandPromptTemplates: true });
        })();
      });
      return { action: "handled" };
    }

    if (cmd === "status") {
      // Fallback for the TUI path: the phone path answers status from the
      // relay subscription in onevent, the moment the wrap arrives, so it
      // reports the live state even mid-run. The input hook only fires once
      // Pi processes the message — after the current turn settles — which is
      // why the subscription is the primary answer.
      debug("input: phone status requested");
      void notifyPhone(statusReport());
      return { action: "handled" };
    }

    if (cmd === "stop") {
      // The interrupt: the one command that does NOT wait for the run to
      // settle. ctx.abort() stops the active turn immediately, exactly like
      // the Esc key; the run then goes through agent_end to agent_settled
      // with aborted set, and the settled handler skips the half-baked reply
      // and restores the photo when the queue is empty. An abort with nothing
      // running is reported as such, so the word is never silent.
      debug("input: phone stop -> ctx.abort()");
      const wasRunning = latestCtx ? !latestCtx.isIdle() : false;
      if (latestCtx) {
        latestCtx.abort();
      }
      s.phoneRunActive = false;
      s.phoneRunTexts = [];
      s.phoneRunError = null;
      // An aborted turn owes no reply, so an hourglass with an empty queue is
      // stale the moment stop lands. Clear it here rather than waiting for
      // the settled handler, so the photo is never stuck on a stopped turn.
      if (s.hourglass && s.queue.length === 0) {
        s.hourglass = false;
        void setPhoto(s.relay, s.state, defaultPhoto(s.state)).catch((err) =>
          debug("command: stop cleared the hourglass", String(err)),
        );
      }
      void notifyPhone(wasRunning ? "Stopped the running turn." : "Already idle; nothing to stop.");
      return { action: "handled" };
    }

    const slash = SLASH_COMMANDS[cmd];
    if (slash) {
      debug("input: phone", cmd, "->", slash);
      s.phoneRunActive = false;
      s.phoneRunTexts = [];
      s.phoneRunError = null;
      // The generic receipt goes out before the dispatch, not from the
      // command handler: the phone learns the word was accepted even when
      // the run never settles or the command's own script later fails. The
      // commands keep their own outcome messages; this is the "I heard you"
      // half, so a bare word is never silent.
      void notifyPhone(`${cmd}: acknowledged.`);
      runWhenIdle(() => {
        void pi.sendUserMessage(slash, { expandPromptTemplates: true });
      });
      return { action: "handled" };
    }

    return { action: "continue" };
  });

  // /help: list the commands. Pi has no built-in /help. The list goes to the
  // phone relay when a session is connected, so `help` from Damus answers
  // there; typed in the TUI with no relay connection it does nothing visible,
  // which is why the phone word is the primary way to ask for it.
  pi.registerCommand("help", {
    description: "List the phone session commands and their slash equivalents (phone: help)",
    handler: async () => {
      debug("command: help requested");
      await notifyPhone(HELP_TEXT);
    },
  });

  // /clear: the manual recovery, done from prose. It deletes the current
  // session file, starts a fresh session in the same directory, names it
  // after the topic, and tells the phone it is done. The phone's clear and
  // reset words both dispatch here.
  pi.registerCommand("clear", {
    description: "Delete this session, start a fresh one named after the topic (phone: clear, reset)",
    handler: async (_args: string, cmdCtx: ExtensionCommandContext) => {
      const s = sync;
      const topic = s ? s.state.topic : undefined;
      const oldSessionFile = cmdCtx.sessionManager.getSessionFile();
      // Delete the old session file first: a clear is a purge, not an abandon.
      if (oldSessionFile) {
        try {
          fs.unlinkSync(oldSessionFile);
          debug("command: clear deleted", oldSessionFile);
        } catch (err) {
          debug("command: clear delete failed", String(err));
        }
      }
      const result = await cmdCtx.newSession({
        // Name the new session in setup, which runs against the new session's
        // real SessionManager. The replacement context passed to withSession
        // has no setSessionName, so naming there silently does nothing; setup
        // is the reliable place. The DM extension re-checks for a name right
        // after the new session starts, so it connects once this lands.
        setup: topic
          ? (sm) => {
              sm.appendSessionInfo(topic);
            }
          : undefined,
        withSession: async (_replacement: ReplacementCtx) => {
          // The one addition: tell the phone the clear succeeded.
          if (s) {
            try {
              await sendDirectMessage(s.relay, "Context cleared. Fresh session started.", s.state);
              debug("command: clear confirmation sent");
            } catch (err) {
              debug("command: clear confirmation failed", String(err));
            }
          }
        },
      });
      debug("command: clear", result.cancelled ? "cancelled" : "done");
    },
  });

  // /restart: the big hammer, run detached. This kills every Pi session,
  // including this one, so the kill-and-restore runs outside any Pi process.
  pi.registerCommand("restart", {
    description: "Restart every Pi session on this machine (phone: restart)",
    handler: async () => {
      debug("command: restart requested");
      // No phone pre-notification: the input hook's generic receipt already
      // told the phone the word was accepted, and this session dies with the
      // restart, so anything sent from here races the kill.
      const launched = launchScript(path.join(scriptsDir, "restart-all-pi-sessions.sh"));
      debug("command: restart script launched detached", String(launched));
    },
  });

  // /archive: archive THIS topic. The script updates the bot profile to an
  // [archived] display name, removes the pubkey from the allowlist, and
  // moves the topic directory to archived/. It runs detached because it ends
  // this session's connection. The topic is this session's name.
  pi.registerCommand("archive", {
    description: "Archive this topic: profile, allowlist, move the topic dir (phone: archive)",
    handler: async () => {
      const s = sync;
      const topic = s ? s.state.topic : undefined;
      debug("command: archive requested for", JSON.stringify(topic));
      if (!topic) {
        await notifyPhone("Error: no topic to archive. EOL");
        return;
      }
      // The input hook's generic receipt is the "archiving now" half; the
      // script runs detached because this connection ends with the archive.
      const launched = launchScript(path.join(scriptsDir, "archive-topic.sh"), topic);
      debug("command: archive script launched detached", String(launched));
    },
  });

  // /restore: restore tmux windows for the active topics. Runs detached; it
  // only ever starts pi into a plain shell, never over a running program,
  // so it is safe to fire from a session.
  pi.registerCommand("restore", {
    description: "Restore tmux windows for the active topics (phone: restore)",
    handler: async () => {
      debug("command: restore requested");
      // The input hook's generic receipt is the "restoring now" half.
      const launched = launchScript(path.join(scriptsDir, "restore-pi-nostr-tmux.sh"));
      debug("command: restore script launched detached", String(launched));
    },
  });

  // The skill sets the session name mid-session, after session_start.
  pi.on("session_info_changed", (_event, ctx) => {
    latestCtx = ctx;
    currentCtx = ctx;
    debug("hook: session_info_changed");
    void connect(pi);
  });

  pi.on("session_shutdown", () => {
    teardown();
    pendingPhoneRun = null;
    thinkingTail = [];
    activeTool = null;
    completedToolCalls.clear();
    if (watcher) {
      watcher.close();
      watcher = null;
    }
    latestCtx = null;
  });

  // message_update fires for every streaming assistant token. Capture the
  // tail of the accumulated output — thinking blocks and text blocks — so the
  // status command can show what the running turn is saying, and read the
  // streaming toolCall block so status can name the tool while its arguments
  // stream, before tool_execution_start fires. Tool-call-only updates keep
  // the previous tail: the tail is only replaced when an update actually
  // carries output. A finished toolCall block still sits in the streaming
  // message, so completedToolCalls stops it re-setting the name after the
  // call ended. The handler only slices strings: no I/O, no model calls,
  // nothing that can slow a stream or fail.
  pi.on("message_update", (event) => {
    const message = (event as { message?: { role?: string; content?: unknown } }).message;
    if (!message || message.role !== "assistant") return;
    const content = Array.isArray(message.content) ? message.content : [];
    // Only the block the stream is writing right now is live output. A
    // finished text block from an earlier part of the run is history, not
    // thinking, and must not be reported as "Last thinking"; the assistant
    // text of the run stays out of status entirely.
    const ame = (event as { assistantMessageEvent?: { type?: string; contentIndex?: number } }).assistantMessageEvent;
    const liveIndex = ame && typeof ame.contentIndex === "number" ? ame.contentIndex : -1;
    let text = "";
    let streamingTool: { id?: string; name?: string } | null = null;
    for (let i = 0; i < content.length; i++) {
      const block = content[i] as { type?: string; text?: string; id?: string; name?: string };
      if (!block) continue;
      if (block.type === "toolCall" && typeof block.name === "string") {
        streamingTool = { id: block.id, name: block.name };
      }
      if ((block.type === "text" || block.type === "thinking") && typeof block.text === "string") {
        if (liveIndex === -1 || i === liveIndex) text += block.text;
      }
    }
    if (text.trim().length > 0) {
      const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
      thinkingTail = lines.slice(-THINKING_TAIL_LINES);
    }
    // A new tool call means the text captured so far is finished: clear the
    // tail so status never shows a previous reply as the current thinking.
    if (streamingTool && streamingTool.id && streamingTool.name && !completedToolCalls.has(streamingTool.id)) {
      thinkingTail = [];
      activeTool = streamingTool.name;
    }
  });

  // tool_execution_start and tool_execution_end track what the running turn
  // is doing between text updates, so status can report the active tool
  // instead of silence. tool_execution_end also fires for blocked and
  // aborted calls, so the name never sticks after a run ends; the id joins
  // completedToolCalls so later streaming updates do not re-set it.
  pi.on("tool_execution_start", (event) => {
    const e = event as { toolName?: string };
    thinkingTail = [];
    activeTool = e.toolName ?? null;
  });

  pi.on("tool_execution_end", (event) => {
    const id = (event as { toolCallId?: string }).toolCallId;
    if (id) completedToolCalls.add(id);
    activeTool = null;
  });

  pi.on("agent_end", (event) => {
    const messages = event.messages as unknown[];
    const texts = assistantTexts(messages);
    // A failed model call ends the run with an assistant message that carries
    // no content and an errorMessage, for example "Context size has been
    // exceeded." Capture that so the phone is told why, instead of getting
    // a bare EOL for a turn that never produced an answer.
    const error = lastAssistantError(messages);
    const s = sync;
    if (s && s.phoneRunActive) {
      debug("hook: agent_end collected", texts.length, "assistant text block(s)", error ? `error ${JSON.stringify(error)}` : "");
      s.phoneRunTexts.push(...texts);
      if (error) s.phoneRunError = error;
      return;
    }
    // The relay is down mid phone-run. Keep collecting so the reply is not
    // lost; the next connect publishes what was gathered.
    if (!s && pendingPhoneRun) {
      pendingPhoneRun.phoneRunTexts.push(...texts);
      if (error) pendingPhoneRun.phoneRunError = error;
      debug("hook: agent_end collected while relay is down", texts.length, "assistant text block(s)");
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    latestCtx = ctx;
    currentCtx = ctx;
    const s = sync;
    debug("agent_settled: phoneRunActive", s ? s.phoneRunActive : "no-sync", "aborted", event.aborted);
    if (s && s.phoneRunActive) {
      s.phoneRunActive = false;
      const texts = s.phoneRunTexts;
      s.phoneRunTexts = [];
      let replyPending = false;
      if (!event.aborted && texts.length === 0) {
        // A phone run that settled with no assistant text still owes the
        // phone an answer. A failed model call says why, followed by EOL;
        // anything else gets just EOL. An empty turn is never silent.
        const body = s.phoneRunError ? `Error: ${s.phoneRunError}. EOL` : "EOL";
        s.phoneRunError = null;
        try {
          await sendDirectMessage(s.relay, body, s.state);
          debug("agent_settled: empty turn, sent", JSON.stringify(body));
        } catch (err) {
          debug("agent_settled: empty-turn reply failed", String(err));
          pendingPhoneRun = { dir: s.state.dir, phoneRunTexts: [body], queue: [], settled: true };
          replyPending = true;
        }
      }
      if (!replyPending && !event.aborted && texts.length > 0) {
        try {
          await sendDirectMessage(s.relay, texts.join("\n\n"), s.state);
          debug("agent_settled: reply published");
        } catch (err) {
          debug("agent_settled: publish failed", String(err));
          // The relay died between connect and publish. Hand the texts to the
          // next connect, which publishes them once the relay is back.
          pendingPhoneRun = { dir: s.state.dir, phoneRunTexts: texts, queue: [], settled: true };
          replyPending = true;
        }
      }
      // The hourglass ends when the reply is out, the run was aborted, or
      // there was nothing to send — but only when the queue is empty: more
      // queued messages mean the thread is still owed replies, so the
      // hourglass stays up until the last of them is answered.
      // A reply handed to pendingPhoneRun keeps the hourglass until the next
      // connect publishes it and restores.
      if (!replyPending && s.queue.length === 0) {
        s.hourglass = false;
        void setPhoto(s.relay, s.state, defaultPhoto(s.state)).catch((err) =>
          debug("agent_settled: photo restore failed", String(err)),
        );
      } else if (!replyPending) {
        debug("agent_settled: queue not empty, hourglass stays");
      }
    } else if (!s && pendingPhoneRun) {
      // The run settled while the relay was down. Remember that; the next
      // connect publishes the gathered texts.
      pendingPhoneRun.settled = true;
    }
    // Always drain here. A message that arrived during a keyboard run waits
    // for the run to end; when any run settles, Pi is idle again and the
    // queue can go in.
    drain(pi);
  });
}
