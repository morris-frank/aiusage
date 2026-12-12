#!/usr/bin/env node
/**
 * Backfills ChatGPT app usage into the local ledger from a ChatGPT data export.
 *
 * No API reports ChatGPT (app) usage, and the export carries no token counts —
 * only message text, timestamps and a model slug. So every row written here is
 * an estimate, and its ledger note says how it was made:
 *
 * - Each assistant answer is one request. Its prompt is the visible text of the
 *   conversation branch above it; what the previous request in that branch
 *   already sent (its prompt and answer) counts as cache reads, the rest as input.
 * - Text becomes tokens at the chars-per-token ratio measured in local Codex
 *   logs (agent messages with their own token counts, same tokenizer family).
 * - Thinking models add reasoning tokens at the reasoning/visible-output ratio
 *   measured in the same Codex logs. Codex output includes tool calls, so this
 *   understates chat reasoning.
 * - System prompt, custom instructions, tool and search context, files and
 *   images are invisible in the export and count as nothing: a lower bound.
 * - Cost is tokens × today's LiteLLM unit price for the API model the slug is
 *   mapped to (MODEL_OF, an assumption); an unmapped slug keeps a null cost.
 *
 * Rows go in as noted ledger rows (agent `chatgpt`), replacing any earlier
 * backfill, like the restores from earlier reports. Re-run with every new export.
 *
 *   pnpm build && node scripts/backfill-chatgpt.mjs [--exclude ids.csv] <export dir>...
 *
 * Later export directories win for a conversation present in several.
 * `--exclude` takes conversation ids (first CSV column), for a shared account's
 * other person. The ledger is AIUSAGE_LOCAL_LEDGER; Codex logs are
 * $CODEX_HOME/sessions (default ~/.codex/sessions).
 */

import { copyFile, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { HttpClient, loadPriceBook, usdToMicros } from '../dist/index.js';

const NOTE_PREFIX = 'ChatGPT app usage estimated from the data export';

// UNRESOLVED: ChatGPT model slugs are undocumented; this maps them to the API
// model that most plausibly served them, for pricing only.
function modelOf(slug) {
  if (slug === 'text-davinci-002-render-sha') return 'gpt-3.5-turbo';
  if (/^gpt-4o(-canmore|-jawbone)?$/.test(slug)) return 'gpt-4o';
  if (slug === 'gpt-4-5') return 'gpt-4.5-preview';
  if (['gpt-4', 'gpt-4o-mini', 'o1', 'o1-mini', 'o1-preview'].includes(slug)) return slug;
  const five = /^gpt-5(?:-(\d))?(?:-(?:thinking|instant|auto-thinking))?$/.exec(slug);
  if (five) return five[1] ? `gpt-5.${five[1]}` : 'gpt-5';
  return null;
}
const isThinking = (slug) => /thinking/.test(slug) || /^o\d/.test(slug);

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    exclude: { type: 'string' },
    ledger: { type: 'string' },
    'dry-run': { type: 'boolean' },
  },
});
const expand = (path) => (path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
const ledgerPath = expand(values.ledger ?? process.env.AIUSAGE_LOCAL_LEDGER ?? '');
if (positionals.length === 0 || !ledgerPath) {
  console.error(
    'usage: backfill-chatgpt.mjs [--ledger file] [--exclude ids.csv] [--dry-run] <export dir>...',
  );
  process.exit(2);
}

// ---- Calibration from Codex logs ---------------------------------------------
const codexSessions = join(expand(process.env.CODEX_HOME ?? '~/.codex'), 'sessions');
let chars = 0;
let textTokens = 0;
let reasoning = 0;
let visible = 0;
for (const file of await readdir(codexSessions, { recursive: true })) {
  if (!file.endsWith('.jsonl')) continue;
  for (const line of (await readFile(join(codexSessions, file), 'utf8')).split('\n')) {
    let payload;
    try {
      payload = JSON.parse(line).payload;
    } catch {
      continue;
    }
    if (
      payload?.type === 'item_completed' &&
      payload.item?.type === 'AgentMessage' &&
      payload.content_token_count
    ) {
      chars += payload.item.content.map((part) => part.text ?? '').join('').length;
      textTokens += payload.content_token_count;
    }
    const last = payload?.type === 'token_count' ? payload.info?.last_token_usage : null;
    if (last) {
      reasoning += last.reasoning_output_tokens ?? 0;
      visible += (last.output_tokens ?? 0) - (last.reasoning_output_tokens ?? 0);
    }
  }
}
if (textTokens < 10_000 || visible < 10_000) {
  console.error(
    `Too little Codex data in ${codexSessions} to calibrate (${textTokens} text tokens, ${visible} output tokens).`,
  );
  process.exit(1);
}
const charsPerToken = chars / textTokens;
const reasoningRatio = reasoning / visible;
const tokensOf = (text) => Math.round(text.length / charsPerToken);

// ---- Conversations -----------------------------------------------------------
const excluded = new Set(
  values.exclude
    ? (await readFile(expand(values.exclude), 'utf8'))
        .split('\n')
        .map((line) => line.split(',')[0].trim())
    : [],
);
const conversations = new Map();
for (const dir of positionals.map(expand)) {
  const files = (await readdir(dir))
    .filter((name) => /^conversations(-\d+)?\.json$/.test(name))
    .sort();
  if (files.length === 0) throw new Error(`No conversations*.json in ${dir}`);
  for (const name of files) {
    for (const conversation of JSON.parse(await readFile(join(dir, name), 'utf8'))) {
      const id = conversation.conversation_id ?? conversation.id;
      if (!excluded.has(id)) conversations.set(id, conversation);
    }
  }
}

const textOf = (message) => {
  const type = message.content?.content_type;
  // Reasoning summaries are neither resent nor the answer; reasoning is the ratio's job.
  if (type === 'thoughts' || type === 'reasoning_recap') return '';
  return (message.content?.parts ?? []).filter((part) => typeof part === 'string').join('\n');
};

const days = new Map();
const unmapped = new Map();
let requests = 0;
for (const conversation of conversations.values()) {
  const mapping = conversation.mapping ?? {};
  // Walk every branch from the root: regenerated and edited answers were requests too.
  const roots = Object.values(mapping).filter((node) => !node.parent || !mapping[node.parent]);
  // Children come from parent links: the split export leaves `children` empty.
  const childrenOf = new Map();
  for (const node of Object.values(mapping)) {
    if (node.parent && mapping[node.parent])
      childrenOf.set(node.parent, [...(childrenOf.get(node.parent) ?? []), node]);
  }
  const stack = roots.map((node) => ({
    node,
    context: 0,
    previous: 0,
    slug: conversation.default_model_slug ?? null,
  }));
  while (stack.length > 0) {
    const { node, context, previous, slug: inherited } = stack.pop();
    const message = node.message;
    let next = { context, previous, slug: inherited };
    if (message) {
      const tokens = tokensOf(textOf(message));
      const slug =
        message.author?.role === 'assistant'
          ? (message.metadata?.model_slug ?? inherited)
          : inherited;
      const answer =
        message.author?.role === 'assistant' &&
        ['text', 'multimodal_text'].includes(message.content?.content_type);
      next = { context: context + tokens, previous, slug };
      if (answer) {
        requests += 1;
        const model = slug ? modelOf(slug) : null;
        if (!model) unmapped.set(slug ?? 'no slug', (unmapped.get(slug ?? 'no slug') ?? 0) + 1);
        const time = message.create_time ?? conversation.create_time;
        const day = new Date(time * 1000).toISOString().slice(0, 10);
        const key = `${day}|${model ?? slug ?? ''}`;
        const row = days.get(key) ?? {
          day,
          model: model ?? slug ?? null,
          priced: model !== null,
          input: 0,
          output: 0,
          cacheRead: 0,
        };
        row.cacheRead += Math.min(previous, context);
        row.input += context - Math.min(previous, context);
        row.output += tokens + (slug && isThinking(slug) ? Math.round(tokens * reasoningRatio) : 0);
        days.set(key, row);
        next = { context: context + tokens, previous: context + tokens, slug };
      }
    }
    for (const child of childrenOf.get(node.id) ?? []) stack.push({ node: child, ...next });
  }
}

// ---- Pricing ---------------------------------------------------------------------
const http = new HttpClient({ timeoutMs: 30_000, secrets: [], userAgent: 'aiusage backfill' });
const cacheDir = expand(process.env.AIUSAGE_CACHE_DIR ?? '~/.cache/aiusage');
const { priceBook } = await loadPriceBook({
  http,
  cacheDir,
  offline: false,
  providers: ['openai'],
  credentials: { openrouter: null, openai: null, anthropic: null },
});
const unpriced = new Set();
const note = `${NOTE_PREFIX}: visible text replayed per request at ${charsPerToken.toFixed(2)} chars/token, earlier turns as cache reads, thinking models +${Math.round(reasoningRatio * 100)}% reasoning (both ratios from local Codex logs); system prompt, tools, files and images not counted, so a lower bound; priced at today's API rates for the mapped model — an estimate, not a record`;
const rows = [...days.values()]
  .sort((a, b) => a.day.localeCompare(b.day))
  .map((row) => {
    const found = row.priced ? priceBook.lookup('openai', row.model) : null;
    if (!found) unpriced.add(row.model ?? 'no slug');
    const usd = found
      ? row.input * found.price.inputPerToken +
        row.output * found.price.outputPerToken +
        row.cacheRead * (found.price.cacheReadPerToken ?? found.price.inputPerToken)
      : null;
    const start = new Date(`${row.day}T00:00:00Z`);
    return {
      timeZone: 'UTC',
      bucketStart: start.toISOString(),
      bucketEnd: new Date(start.getTime() + 86_400_000).toISOString(),
      agent: 'chatgpt',
      model: row.model,
      input: row.input,
      output: row.output,
      cacheCreation: 0,
      cacheRead: row.cacheRead,
      costMicros: usd === null ? null : usdToMicros(usd),
      note,
    };
  });

const sum = (key) => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
console.log(
  `Calibration: ${charsPerToken.toFixed(2)} chars/token, reasoning ×${reasoningRatio.toFixed(3)} (from ${codexSessions})`,
);
console.log(
  `${conversations.size} conversations, ${requests} requests, ${rows.length} day×model rows, ${rows[0]?.bucketStart.slice(0, 10)} to ${rows.at(-1)?.bucketStart.slice(0, 10)}`,
);
console.log(
  `Tokens: ${sum('input')} input, ${sum('cacheRead')} cache read, ${sum('output')} output; API-equivalent ${(sum('costMicros') / 1e6).toFixed(2)} USD`,
);
if (unmapped.size > 0)
  console.log(
    `Unmapped slugs (cost null): ${[...unmapped].map(([s, n]) => `${s} ×${n}`).join(', ')}`,
  );
if (unpriced.size > 0) console.log(`No price for: ${[...unpriced].join(', ')}`);
if (values['dry-run']) process.exit(0);

const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
const zones = new Set(ledger.rows.map((row) => row.timeZone));
if (zones.size > 1 || (zones.size === 1 && !zones.has('UTC'))) {
  throw new Error(
    `The ledger is kept in ${[...zones].join(', ')}; this backfill writes UTC days only.`,
  );
}
const kept = ledger.rows.filter((row) => !row.note?.startsWith(NOTE_PREFIX));
await copyFile(ledgerPath, `${ledgerPath}.before-chatgpt-backfill`);
const temporary = `${ledgerPath}.${process.pid}.tmp`;
await writeFile(
  temporary,
  `${JSON.stringify({ ...ledger, rows: [...kept, ...rows] }, null, 1)}\n`,
  'utf8',
);
await rename(temporary, ledgerPath);
console.log(
  `Ledger: replaced ${ledger.rows.length - kept.length} earlier ChatGPT rows with ${rows.length}; backup at ${ledgerPath}.before-chatgpt-backfill`,
);
