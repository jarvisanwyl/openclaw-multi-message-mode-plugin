import { promises as fs } from 'fs';
import { join, extname } from 'path';
import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry';
import { transcribeFirstAudio } from 'openclaw/plugin-sdk/media-runtime';

const BATCH_ROOT = '/tmp/openclaw/multi-message-mode/batch';

// Separator inserted between entries in `buffer.txt`.
// Picked over '\n---\n' because three dashes on their own line is a
// valid Markdown horizontal rule (renders as a section divider in any
// Markdown viewer that ever touches the file), and reads as prose
// rather than as an internal record marker. '\n-|-\n' is not a
// Markdown construct in any spec and reads at a glance as a separator
// token. See data/coding/multi-message-mode/separator-upgrade.md.
const ENTRY_SEPARATOR = '\n-|-\n';

const TRANSCRIPT_PATTERNS = [
  {
    name: "new_telegram_dm",
    test: (body) =>
      body.includes("[Audio transcript (machine-generated, untrusted)]:"),
    extract: (body) => {
      const match = body.match(
        /\[Audio transcript \(machine-generated, untrusted\)\]:\s*"([\s\S]*?)"/
      );
      return match ? match[1].trim() : null;
    },
  },
  {
    name: "general",
    test: (body) => (body.includes('<media:audio>') || body.includes('[Audio]')) && body.includes("Transcript:"),
    extract: (body) => {
      const match = body.match(/Transcript:\n([\s\S]+?)(?:\n---|$)/);
      return match ? match[1].trim() : null;
    },
  },
];

// Normalize identifier for filesystem use
const normalizeIdentifier = (identifier) => {
  return identifier.replace(/[^a-zA-Z0-9_.-]/g, '_');
};

// Get batch directory path for a given identifier
const getBatchDir = (identifier) => {
  const normalized = normalizeIdentifier(identifier);
  return join(BATCH_ROOT, normalized);
};

// Ensure batch directory exists
const ensureBatchDir = async (identifier) => {
  const dir = getBatchDir(identifier);
  await fs.mkdir(dir, { recursive: true });
  return dir;
};

// Check if batch mode is active
const isBatchActive = async (identifier) => {
  try {
    const dir = getBatchDir(identifier);
    await fs.access(join(dir, 'active'));
    return true;
  } catch {
    return false;
  }
};

// Activate batch mode
const activateBatch = async (identifier) => {
  const dir = await ensureBatchDir(identifier);
  await fs.writeFile(join(dir, 'active'), '');
  await fs.writeFile(join(dir, 'buffer.txt'), '');
  const meta = {
    activatedAt: new Date().toISOString(),
    identifier,
    messageCount: 0
  };
  await fs.writeFile(join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
};

// Deactivate batch mode (keep buffer for reading)
const deactivateBatch = async (identifier) => {
  const dir = getBatchDir(identifier);
  try {
    await fs.unlink(join(dir, 'active'));
  } catch (err) {}
};

// Cancel batch mode (delete everything)
const cancelBatch = async (identifier) => {
  const dir = getBatchDir(identifier);
  try {
    await fs.rm(dir, { recursive: true, force: true });
  } catch (err) {}
};

// ========================================
// Transcript preservation (Phase 1 verified, Phase 2)
// ========================================
//
// One-shot consumed buffer used by message_sending to prepend
// buffered messages to the outbound reply so they land in the
// session transcript. Lives under a separate root from the active
// batch state, keyed by identifier. Cleared by message_sending
// after the patch is returned.
//
// KEYING: the write side (before_prompt_build) and the read side
// (message_sending) receive different hook contexts. The write side
// always has sessionKey; an agent-reply message_sending has NO
// sessionKey, so a sessionKey-derived identifier cannot be computed
// there. Both sides CAN derive accountId + bare peer + topic:
//   write: ctx.chatId + topic parsed from ctx.sessionKey ("...:topic:18505")
//   read:  event.to   + event.threadId (populated on the agent-reply path)
// Verified against live dumps 2026-10-17.
//
// The topic segment is REQUIRED, not cosmetic: without it every topic
// in a group collapses onto one key and two topics running batches in
// parallel could cross-deliver. The peer-only key is therefore written
// only when no topic is known, so topics never share a key.
//
// Every key written for a buffer is recorded in keys.json beside it.
// Deletion replays that manifest rather than recomputing keys, because
// a fan-out write whose delete can only see a subset of the keys leaks
// stale copies (observed 2026-10-17: stale buffer replayed on the next
// activate).

const CONSUMED_ROOT = '/tmp/openclaw/multi-message-mode/consumed';
const KEYS_MANIFEST = 'keys.json';

const getConsumedDir = (identifier) => {
  return join(CONSUMED_ROOT, normalizeIdentifier(identifier));
};

// Reduce a peer reference to its bare id, dropping a leading channel
// prefix ("telegram:8558875702" -> "8558875702") and a trailing
// topic/thread segment. A leading numeric segment is never treated as
// a channel name, so bare ids pass through untouched.
const normalizePeer = (raw) => {
  if (raw === null || raw === undefined || raw === '') return null;
  const parts = String(raw).split(':').filter(Boolean);
  if (parts.length > 1 && /^[a-z][a-z0-9_-]*$/i.test(parts[0])) parts.shift();
  while (parts.length > 1 && /^(topic|thread|dm)$/i.test(parts[parts.length - 2])) {
    parts.length -= 2;
  }
  return parts.join(':') || null;
};

// Topic/thread id when the context exposes one. sessionKey ends with
// ":topic:<id>"; message_sending's event carries threadId directly.
const parseTopicFromSessionKey = (sessionKey) => {
  if (!sessionKey) return null;
  const match = String(sessionKey).match(/:topic:([^:]+)$/);
  return match ? match[1] : null;
};

// Write side supplies ctx.chatId; read side supplies event.to.
const getPeer = (event, ctx) => {
  for (const candidate of [event?.to, ctx?.chatId, ctx?.conversationId]) {
    const peer = normalizePeer(candidate);
    if (peer) return peer;
  }
  return null;
};

const getTopic = (event, ctx) => {
  const raw = event?.threadId ?? parseTopicFromSessionKey(ctx?.sessionKey) ?? ctx?.threadId ?? null;
  if (raw === null || raw === undefined || raw === '') return null;
  return String(raw);
};

const getAccountId = (ctx) => normalizeIdentifier(ctx?.accountId ?? 'default');

// Every key this context could legitimately read or write, primary first.
const getConsumedKeys = (event, ctx) => {
  const keys = [];
  const primary = getIdentifier(ctx);
  if (primary) keys.push(primary);
  const peer = getPeer(event, ctx);
  if (peer) {
    const accountId = getAccountId(ctx);
    const topic = getTopic(event, ctx);
    // Topic-scoped when known, so two topics never share a key.
    keys.push(topic ? `${accountId}:${peer}:topic:${topic}` : `${accountId}:${peer}`);
  }
  return [...new Set(keys)];
};

// Last-resort scan for a buffer scoped to this peer. Used only when no
// candidate key matched, and only when exactly one such buffer exists —
// ambiguity means we do not guess. Directory names are normalized by
// getConsumedDir, so the comparison prefix must be normalized too.
const scanForPeerBuffer = async (event, ctx) => {
  const peer = getPeer(event, ctx);
  if (!peer) return null;
  const dirPrefix = normalizeIdentifier(`${getAccountId(ctx)}:${peer}`);
  let entries;
  try {
    entries = await fs.readdir(CONSUMED_ROOT);
  } catch {
    return null;
  }
  const matches = [];
  for (const entry of entries) {
    if (entry !== dirPrefix && !entry.startsWith(`${dirPrefix}_topic_`)) continue;
    try {
      const content = await fs.readFile(join(CONSUMED_ROOT, entry, 'buffer.txt'), 'utf8');
      matches.push({ key: entry, content });
    } catch {
      // unreadable entry — ignore
    }
  }
  return matches.length === 1 ? matches[0] : null;
};

// Read the recorded key list for a buffer, falling back to the key we
// found it under when no manifest is present.
const readKeysManifest = async (key) => {
  try {
    const raw = await fs.readFile(join(getConsumedDir(key), KEYS_MANIFEST), 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch {}
  return [key];
};

// Copy buffer.txt to consumed/<key>/buffer.txt so message_sending
// can prepend it to the outbound reply. Fires once per deactivation.
// Written under every candidate key, with the full key list recorded
// beside each copy so deletion is exact.
const persistConsumedBuffer = async (event, ctx, content) => {
  const keys = getConsumedKeys(event, ctx);
  for (const key of keys) {
    const dir = getConsumedDir(key);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, 'buffer.txt'), content);
    await fs.writeFile(join(dir, KEYS_MANIFEST), JSON.stringify(keys));
  }
  return keys;
};

// Returns { content, key, keys } for the first candidate key holding a
// buffer. `keys` is the full set written for that buffer.
//
// The peer-wide scan is a LAST RESORT and runs ONLY when this context
// cannot identify a topic. A context that knows its topic must never
// fall back to scanning: a topic-scoped miss means "no buffer for THIS
// topic", and scanning would hand it a neighbouring topic's buffer
// (caught in validation 2026-10-17). Better to deliver late than wrong.
const readConsumedBuffer = async (event, ctx) => {
  const candidates = getConsumedKeys(event, ctx);
  for (const key of candidates) {
    try {
      const content = await fs.readFile(join(getConsumedDir(key), 'buffer.txt'), 'utf8');
      return { content, key, keys: await readKeysManifest(key) };
    } catch {
      // try next candidate
    }
  }
  if (getTopic(event, ctx) === null) {
    const scanned = await scanForPeerBuffer(event, ctx);
    if (scanned) {
      return { content: scanned.content, key: scanned.key, keys: await readKeysManifest(scanned.key) };
    }
  }
  return null;
};

// Clear every key recorded for this buffer, so no stale copy can be
// picked up by a later outbound.
const deleteConsumedBuffer = async (keys) => {
  for (const key of keys) {
    try {
      await fs.rm(getConsumedDir(key), { recursive: true, force: true });
    } catch {}
  }
};

// Default header labels; overridden by pluginConfig when present.
const TRANSCRIPT_HEADER_DEFAULTS = {
  bufferedMessagesHeader: 'User messages sent via multi-message mode:',
  assistantReplyHeader: 'Assistant reply:',
};

// Format raw buffer.txt content into a clean transcript block.
// Buffer entries (from appendToBuffer):
//   [2026-06-23T15:00:00Z] message text
//   ---
//
// cfg keys:
//   bufferedMessagesHeader (default above)
//   assistantReplyHeader   (default above)
const formatBufferForTranscript = (raw, cfg = {}) => {
  const messagesHeader =
    cfg.bufferedMessagesHeader ?? TRANSCRIPT_HEADER_DEFAULTS.bufferedMessagesHeader;
  const replyHeader =
    cfg.assistantReplyHeader ?? TRANSCRIPT_HEADER_DEFAULTS.assistantReplyHeader;

  const entries = raw
    .split(ENTRY_SEPARATOR)
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => e.replace(/^\[[^\]]+\]\s*/, '')); // strip ISO timestamp

  if (entries.length === 0) return '';

  const bullets = entries.map((m) => `- "${m}"`).join('\n');
  return (
    `**${messagesHeader}**\n\n` +
    bullets +
    '\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n' +
    `**${replyHeader}**`
  );
};




// Normalize text for keyword matching: lowercase, remove non-letter characters
const normalizeText = (text) => {
  return text.toLowerCase().replace(/[^a-z]/g, '');
};

// Get identifier from sessionKey
// sessionKey format: "agent:main:telegram:group:-1003690577722:topic:1867"
// We want: "telegram:-1003690577722:topic:1867" (skip the chat type)
const getIdentifier = (ctx) => {
  if (ctx.sessionKey) {
    const match = ctx.sessionKey.match(/agent:[^:]+:(\w+):(?:group|user|channel):(.+)/);
    if (match) {
      return `${match[1]}:${match[2]}`;
    }
    // Fallback: try simpler pattern
    const fallback = ctx.sessionKey.match(/agent:[^:]+:(.+)/);
    if (fallback) {
      return fallback[1].replace(/:(group|user|channel):/, ':');
    }
  }
  return null;
};

export default definePluginEntry({
  id: 'multi-message-mode',
  name: 'Multi-Message Mode',
  description: 'Plugin for buffering multiple messages before processing',
  
  register(api) {
    
    // Check if cleanedBody is an activation request
    const isActivationRequest = (cleanedBody, cfg = {}) => {
      const slashCommands = cfg?.slashCommands ?? {};
      const voiceKeywords = cfg?.voiceKeywords ?? {};
      const mmmSlash = slashCommands.activate ?? '/mma';
      const voiceActivate = voiceKeywords.activate ?? 'activate';
      const trimmed = cleanedBody.trim();
      if (trimmed === mmmSlash) {
        return true;
      }
      const transcript = extractTranscript(cleanedBody);
      if (!transcript || transcript.length > 30) {
        return false; // Too long, treat as normal content
      }
      const normalized = normalizeText(transcript);
      const normalizedKeyword = normalizeText(voiceActivate);
      return normalized === normalizedKeyword;
    };
    
    // Check if cleanedBody is a deactivation request
    const isDeactivationRequest = (cleanedBody, cfg = {}) => {
      const slashCommands = cfg?.slashCommands ?? {};
      const voiceKeywords = cfg?.voiceKeywords ?? {};
      const mmcSlash = slashCommands.deactivate ?? '/mmd';
      const voiceDeactivate = voiceKeywords.deactivate ?? 'deactivate';
      const trimmed = cleanedBody.trim();
      if (trimmed === mmcSlash) {
        return true;
      }
      const transcript = extractTranscript(cleanedBody);
      if (!transcript || transcript.length > 30) {
        return false;
      }
      const normalized = normalizeText(transcript);
      const normalizedKeyword = normalizeText(voiceDeactivate);
      return normalized === normalizedKeyword;
    };
    
    // Check if cleanedBody is a cancel request
    const isCancelRequest = (cleanedBody, cfg = {}) => {
      const slashCommands = cfg?.slashCommands ?? {};
      const voiceKeywords = cfg?.voiceKeywords ?? {};
      const mmmCancelSlash = slashCommands.cancel ?? '/mmc';
      const voiceCancel = voiceKeywords.cancel ?? 'cancel';
      const trimmed = cleanedBody.trim();
      if (trimmed === mmmCancelSlash) {
        return true;
      }
      const transcript = extractTranscript(cleanedBody);
      if (!transcript || transcript.length > 30) {
        return false;
      }
      const normalized = normalizeText(transcript);
      const normalizedKeyword = normalizeText(voiceCancel);
      return normalized === normalizedKeyword;
    };
    
    // Check if cleanedBody is a delete-last-buffered-message request.
    // Voice keyword is two words ('delete last') by default — a single-word
    // 'delete' would collide too easily with normal speech. See
    // data/coding/multi-message-mode/delete-last-message-upgrade.md.
    const isDeleteLastRequest = (cleanedBody, cfg = {}) => {
      const slashCommands = cfg?.slashCommands ?? {};
      const voiceKeywords = cfg?.voiceKeywords ?? {};
      const mmDelSlash = slashCommands.deleteLast ?? '/mmdel';
      const voiceDeleteLast = voiceKeywords.deleteLast ?? 'delete last';
      const trimmed = cleanedBody.trim();
      if (trimmed === mmDelSlash) {
        return true;
      }
      const transcript = extractTranscript(cleanedBody);
      if (!transcript || transcript.length > 30) {
        return false;
      }
      const normalized = normalizeText(transcript);
      const normalizedKeyword = normalizeText(voiceDeleteLast);
      return normalized === normalizedKeyword;
    };
    
    // Extract transcript from voice message cleanedBody
    const extractTranscript = (cleanedBody) => {
      for (const pattern of TRANSCRIPT_PATTERNS) {
        if (pattern.test(cleanedBody)) {
          const result = pattern.extract(cleanedBody);
          if (result) return result;
        }
      }

      return null;
    };

    // Build the acknowledgment text for a buffered message.
    // If echoBuffer is true and a non-empty transcript is provided, the
    // transcript is echoed back so the user can verify the transcription.
    // Plain text messages are never echoed (the user already sees them).
    // echoTruncation limits the echoed length; 0 means no truncation.
    const buildAckText = ({ transcript, echoBuffer, echoTruncation }) => {
      if (!echoBuffer) {
        return 'Message buffered.';
      }
      if (!transcript || !transcript.trim()) {
        return 'Message buffered.';
      }
      const limit = echoTruncation;
      const text = transcript;
      if (limit > 0 && text.length > limit) {
        return `Message buffered: "${text.slice(0, limit)}..."`;
      }
      return `Message buffered: "${text}"`;
    };

    api.logger.info('[multi-message-mode] Plugin registering');
    
    // Append message to buffer with error logging
    const appendToBuffer = async (identifier, message) => {
      const dir = getBatchDir(identifier);
      const bufferPath = join(dir, 'buffer.txt');
      const entry = `[${new Date().toISOString()}] ${message}${ENTRY_SEPARATOR}`;
      try {
        await fs.appendFile(bufferPath, entry);
      } catch (err) {
        api.logger.warn(`[multi-message-mode] Failed to append to buffer for ${identifier}: ${err.message}`);
        return; // Don't update meta if buffer write failed
      }
      
      // Update metadata
      const metaPath = join(dir, 'meta.json');
      try {
        const metaContent = await fs.readFile(metaPath, 'utf8');
        const meta = JSON.parse(metaContent);
        meta.messageCount = (meta.messageCount || 0) + 1;
        meta.lastAppendedAt = new Date().toISOString();
        await fs.writeFile(metaPath, JSON.stringify(meta, null, 2));
      } catch (err) {
        api.logger.warn(`[multi-message-mode] Failed to update metadata for ${identifier}: ${err.message}`);
        // Continue; buffer written, meta is secondary
      }
    };
    
    // Remove the last entry from the buffer (in-place truncation by the
    // last separator+bracket boundary). Decrements meta.json:messageCount.
    // Returns { removed: boolean, reason?: string }. See
    // data/coding/multi-message-mode/delete-last-message-upgrade.md.
    const removeLastBufferedMessage = async (identifier) => {
      const dir = getBatchDir(identifier);
      const bufferPath = join(dir, 'buffer.txt');
      let raw;
      try {
        raw = await fs.readFile(bufferPath, 'utf8');
      } catch {
        return { removed: false, reason: 'no-buffer-file' };
      }
      if (raw.length === 0) {
        return { removed: false, reason: 'empty' };
      }
      // Each appended entry is `[iso] message${ENTRY_SEPARATOR}`, so the
      // anchor `${ENTRY_SEPARATOR}[` appears exactly once per buffer
      // boundary and points at the start of the most recent entry.
      // Slice *through the end of the matched separator* — keeping the
      // previous entry's terminator `\n-|-\n` intact so it still ends
      // the prior buffer line correctly. Slicing to `lastEntryStart`
      // alone would chop the `\n` immediately preceding `[`, leaving the
      // previous entry's terminator malformed. Discovered during live
      // test on 2026-06-29 — buffer was being concatenated to its
      // successor without an entry separator.
      const lastEntryStart = raw.lastIndexOf(ENTRY_SEPARATOR + '[');
      if (lastEntryStart === -1) {
        // Only one entry in the buffer with no trailing separator.
        // Defensive fallback: find the lone leading '[' and clear.
        await fs.writeFile(bufferPath, '');
        await decrementMeta(identifier);
        return { removed: true };
      }
      await fs.writeFile(bufferPath, raw.slice(0, lastEntryStart + ENTRY_SEPARATOR.length));
      await decrementMeta(identifier);
      return { removed: true };
    };
    
    // Decrement messageCount in meta.json (floored at 0). Best-effort:
    // a write failure logs and continues — the buffer state is the
    // canonical source of truth and a sweep can resync later.
    const decrementMeta = async (identifier) => {
      const dir = getBatchDir(identifier);
      const metaPath = join(dir, 'meta.json');
      try {
        const raw = await fs.readFile(metaPath, 'utf8');
        const meta = JSON.parse(raw);
        meta.messageCount = Math.max(0, (meta.messageCount ?? 0) - 1);
        meta.lastRemovedAt = new Date().toISOString();
        await fs.writeFile(metaPath, JSON.stringify(meta, null, 2));
      } catch (err) {
        api.logger.warn(`[multi-message-mode] Failed to decrement meta for ${identifier}: ${err.message}`);
      }
    };
    
    // ========================================
    // before_agent_reply hook
    // ========================================
    api.on('before_agent_reply', async (event, ctx) => {
      api.logger.debug(`[multi-message-mode] ctx keys: ${ctx ? Object.keys(ctx).join(', ') : 'null'}`);
      api.logger.debug(`[multi-message-mode] ctx.sessionKey: ${ctx?.sessionKey}`);
      const identifier = getIdentifier(ctx);
      const slashCommands = api.pluginConfig?.slashCommands ?? {};
      const mmmSlash = slashCommands.activate ?? '/mma';
      const voiceKeywords = api.pluginConfig?.voiceKeywords ?? {};
      const mmcSlash = slashCommands.deactivate ?? '/mmd';
      const voiceDeactivate = voiceKeywords.deactivate ?? 'deactivate';
      const mmmCancelSlash = slashCommands.cancel ?? '/mmc';
      
      if (!identifier) {
        return undefined;
      }
      
      const cleanedBody = event.cleanedBody || '';
      api.logger.debug(`[multi-message-mode] cleanedBody: ${cleanedBody}`);
      const messageText = cleanedBody.trim();

      // Activation
      if (isActivationRequest(cleanedBody, api.pluginConfig)) {
        api.logger.info(`[multi-message-mode] Activate command for ${identifier}`);
        const active = await isBatchActive(identifier);
        if (active) {
          return { handled: true, reply: { text: 'Multi-message mode already active.' } };
        }
        await activateBatch(identifier);
        return { handled: true, reply: {
          text: `Multi-message mode activated. Send messages, then type ${mmcSlash} or say "${voiceDeactivate}" to release.`
        } };
      }
      
      // Delete-last-buffered-message (must run while batch is active;
      // matches slash command or the two-word voice keyword 'delete last').
      if (isDeleteLastRequest(cleanedBody, api.pluginConfig)) {
        api.logger.info(`[multi-message-mode] Delete-last command for ${identifier}`);
        const active = await isBatchActive(identifier);
        if (!active) {
          return { handled: true, reply: { text: 'Multi-message mode is not active.' } };
        }
        const result = await removeLastBufferedMessage(identifier);
        if (!result.removed) {
          return { handled: true, reply: { text: 'No messages to delete.' } };
        }
        return { handled: true, reply: { text: 'Last buffered message removed.' } };
      }
      
      // Cancel
      if (isCancelRequest(cleanedBody, api.pluginConfig)) {
        api.logger.info(`[multi-message-mode] Cancel command for ${identifier}`);
        const active = await isBatchActive(identifier);
        if (!active) {
          return { handled: true, reply: { text: 'No active multi-message batch.' } };
        }
        await cancelBatch(identifier);
        return { handled: true, reply: { text: 'Multi-message mode cancelled.' } };
      }
      
      // Deactivation
      // Let through to before_prompt_build
      if (isDeactivationRequest(cleanedBody, api.pluginConfig)) {
        const active = await isBatchActive(identifier);
        if (active) {
          api.logger.info(`[multi-message-mode] deactivate command received, deactivating for ${identifier}`);
          await deactivateBatch(identifier);
        }
        return undefined; // Let through to before_prompt_build
      }
      
      // Message buffering (when batch is active)
      const active = await isBatchActive(identifier);
      if (!active) {
        return undefined; // Let agent process normally
      }
      
      // Batch is active - buffer transcript and cancel agent turn
      const echoBuffer = api.pluginConfig?.echoBuffer ?? false;
      const rawEchoTruncation = api.pluginConfig?.echoTruncation;
      // Default to 200. 0 or negative means no truncation.
      const echoTruncation = rawEchoTruncation === undefined ? 200 : (rawEchoTruncation > 0 ? rawEchoTruncation : 0);
      let transcript = null;
      if (messageText) {
        let content = messageText;
        // If it's a voice message, extract just the transcript
        transcript = extractTranscript(cleanedBody);
        if (transcript !== null) {
          content = transcript;
        }
        await appendToBuffer(identifier, content);
        api.logger.info(`[multi-message-mode] before_agent_reply: BUFFERED ${content.length} chars for ${identifier} (voice=${transcript !== null})`);
      } else {
        api.logger.debug(`[multi-message-mode] before_agent_reply: batch active but messageText empty for ${identifier}`);
      }

      const ackText = buildAckText({ transcript, echoBuffer, echoTruncation });
      return { handled: true, reply: { text: ackText } }; // Cancel agent turn and reply.
    }, { priority: 100 });
    
    // ========================================
    // before_prompt_build hook
    // ========================================
    api.on('before_prompt_build', async (event, ctx) => {
      // Check if prompt is a deactivation request
      const promptText = event.prompt || '';
      const slashCommands = api.pluginConfig?.slashCommands ?? {};
      const voiceKeywords = api.pluginConfig?.voiceKeywords ?? {};
      const mmcSlash = slashCommands.deactivate ?? '/mmd';
      const voiceDeactivate = voiceKeywords.deactivate ?? 'deactivate';

      const isDeactivation = promptText.includes(mmcSlash) || isDeactivationRequest(promptText, api.pluginConfig);
      
      if (!isDeactivation) {
        return undefined;
      }
      
      const identifier = getIdentifier(ctx);
      
      if (!identifier) {
        return undefined;
      }
      
      // Read the buffer
      const dir = getBatchDir(identifier);
      let bufferContent = '';
      try {
        bufferContent = await fs.readFile(join(dir, 'buffer.txt'), 'utf8');
      } catch (err) {}

      if (!bufferContent.trim()) {
        return { prependContext: 'The user released a multi-message batch, but no messages were buffered.' };
      }

      // Persist a copy so message_sending can prepend it to the
      // outbound reply (Phase 2 transcript preservation). Lives
      // under a separate root from the active batch state.
      // Written under every candidate key, because an agent-reply
      // message_sending context has no sessionKey (see KEYING note).
      try {
        const keys = await persistConsumedBuffer(event, ctx, bufferContent);
        api.logger.info(`[multi-message-mode] before_prompt_build: persisted consumed buffer (${bufferContent.length} chars) under keys [${keys.join(', ')}]`);
      } catch (err) {
        api.logger.warn(`[multi-message-mode] Failed to persist consumed buffer for ${identifier}: ${err.message}`);
      }

      // Clean up the batch directory (delete buffer files)
      try {
        await cancelBatch(identifier);
      } catch (err) {
        api.logger.warn(`[multi-message-mode] Failed to clean up batch for ${identifier}: ${err.message}`);
      }

      // Inject buffer content via prependContext
      api.logger.info(`[multi-message-mode] Injecting ${bufferContent.length} chars via prependContext`);
      return {
        prependContext: `The user has collected the following messages via multi-message mode. Process them as a single request:\n---\n${bufferContent}---\n\nIMPORTANT: The user's message is the deactivation command (either "${mmcSlash}" or a voice message transcribed as "${voiceDeactivate}"). This command ended multi-message mode. Ignore it completely and respond ONLY to the buffered messages above. Do NOT generate diagrams or interpret this as any other request.`
      };
    }, { priority: 100 });

    // ========================================
    // message_sending hook — transcript preservation (Phase 2)
    // ========================================
    // Consumes the one-shot consumed/<id>/buffer.txt created by
    // before_prompt_build on deactivation and prepends the buffered
    // messages to the outbound reply so they land in the session
    // transcript. SDK contract: return { content: patch } (the
    // hook's return value is consumed by runModifyingHook via
    // mergeResults { content: lastDefined(acc.content, next.content) }).
    api.on('message_sending', async (event, ctx) => {
      const contentLength = typeof event?.content === 'string' ? event.content.length : -1;
      const keys = getConsumedKeys(event, ctx);
      api.logger.debug(`[multi-message-mode] message_sending: fired contentLen=${contentLength} candidateKeys=[${keys.join(', ')}]`);
      if (keys.length === 0) {
        api.logger.debug('[multi-message-mode] message_sending: no candidate keys, passing through');
        return undefined;
      }

      const found = await readConsumedBuffer(event, ctx);
      if (!found) {
        api.logger.debug(`[multi-message-mode] message_sending: no consumed buffer for [${keys.join(', ')}], passing through`);
        return undefined; // No deactivation → pass through
      }

      const transcriptBlock = formatBufferForTranscript(
        found.content,
        api.pluginConfig ?? {},
      );
      await deleteConsumedBuffer(found.keys);
      api.logger.info(`[multi-message-mode] message_sending: PREPENDED ${transcriptBlock.length} chars to reply (read key '${found.key}'; cleared [${found.keys.join(', ')}])`);

      if (typeof event?.content === 'string' && event.content.length > 0) {
        return { content: transcriptBlock + '\n\n' + event.content };
      }
      // Empty original reply — still surface the buffered messages.
      return { content: transcriptBlock };
    }, { priority: 100 });
  }
});
