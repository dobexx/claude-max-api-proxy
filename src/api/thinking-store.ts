/**
 * Thinking-block store.
 *
 * OpenAI clients (OpenWebUI) drop Claude's thinking blocks and their
 * signatures - they only send back text and tool_calls. In a tool loop the
 * API wants the assistant turn verbatim (thinking + signature + tool_use);
 * across turns, re-sending the same blocks keeps the cached prefix identical.
 * The proxy therefore keeps the complete assistant content of each response
 * for a while and puts it back when the client sends that turn again.
 *
 * Keys: every tool_use id of the response, and a hash of its (whitespace
 * normalized) text. Both are scoped (API account): signatures belong to the
 * organization that produced them.
 *
 * Memory only - never written to disk, never logged. TTL (default 60 min,
 * the cache TTL) is refreshed on every hit; size is bounded by entry count
 * and by an estimate of the stored bytes, oldest entries go first.
 * A miss is harmless: the turn goes without thinking blocks (earlier
 * reasoning is lost for the model, the request still succeeds - adaptive
 * models run with block_binding drop_block).
 */

import { createHash } from "crypto";
import type { ApiContentBlock } from "./types.js";

export interface ThinkingStoreOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxBytes?: number;
  now?: () => number;
}

interface Entry {
  content: ApiContentBlock[];
  keys: string[];
  bytes: number;
  expires: number;
}

/** Text of the text blocks, whitespace-normalized - what the client got as content */
export function contentText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function textKey(scope: string, text: string): string | null {
  const t = contentText(text);
  if (!t) return null;
  return `t:${scope}:${createHash("sha256").update(t).digest("hex")}`;
}

const idKey = (scope: string, id: string) => `id:${scope}:${id}`;

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export class ThinkingStore {
  private entries = new Map<number, Entry>();
  private index = new Map<string, number>();
  private nextId = 1;
  private bytes = 0;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly now: () => number;

  constructor(opts: ThinkingStoreOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 60 * 60 * 1000;
    this.maxEntries = opts.maxEntries ?? 1000;
    this.maxBytes = opts.maxBytes ?? 32 * 1024 * 1024;
    this.now = opts.now ?? Date.now;
  }

  get size(): number {
    this.sweep();
    return this.entries.size;
  }

  /**
   * Keep the assistant content of a finished response. Only worth it when it
   * carries thinking blocks - everything else the client sends back intact.
   */
  remember(content: ApiContentBlock[], scope = ""): void {
    if (!content.some((b) => b.type === "thinking" || b.type === "redacted_thinking")) return;
    const keys: string[] = [];
    for (const b of content) if (b.type === "tool_use") keys.push(idKey(scope, b.id));
    // Text key only for turns without tool calls - tool turns are found by
    // their ids, and short texts like "Moment." repeat across turns
    if (keys.length === 0) {
      const tk = textKey(scope, joinText(content));
      if (tk) keys.push(tk);
    }
    if (keys.length === 0) return;

    const copy = clone(content);
    const bytes = JSON.stringify(copy).length;
    if (bytes > this.maxBytes) return;
    for (const k of keys) this.dropKey(k);
    const id = this.nextId++;
    this.entries.set(id, { content: copy, keys, bytes, expires: this.now() + this.ttlMs });
    for (const k of keys) this.index.set(k, id);
    this.bytes += bytes;
    this.sweep();
  }

  /** Stored content for an assistant turn with these tool calls (all ids must match) */
  forToolCalls(ids: string[], scope = ""): ApiContentBlock[] | undefined {
    if (ids.length === 0) return undefined;
    const entry = this.lookup(idKey(scope, ids[0]));
    if (!entry) return undefined;
    const stored = entry.content.filter((b) => b.type === "tool_use").map((b) => (b as { id: string }).id);
    if (stored.length !== ids.length || stored.some((id, i) => id !== ids[i])) return undefined;
    return clone(entry.content);
  }

  /** Stored content for an assistant turn with this text and no tool calls */
  forText(text: string, scope = ""): ApiContentBlock[] | undefined {
    const k = textKey(scope, text);
    const entry = k ? this.lookup(k) : undefined;
    if (!entry || entry.content.some((b) => b.type === "tool_use")) return undefined;
    return clone(entry.content);
  }

  clear(): void {
    this.entries.clear();
    this.index.clear();
    this.bytes = 0;
  }

  private lookup(key: string): Entry | undefined {
    this.sweep();
    const id = this.index.get(key);
    if (id === undefined) return undefined;
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    // Hit: refresh TTL and move to the young end
    entry.expires = this.now() + this.ttlMs;
    this.entries.delete(id);
    this.entries.set(id, entry);
    return entry;
  }

  private dropKey(key: string): void {
    const id = this.index.get(key);
    if (id !== undefined) this.dropEntry(id);
  }

  private dropEntry(id: number): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    for (const k of entry.keys) if (this.index.get(k) === id) this.index.delete(k);
    this.bytes -= entry.bytes;
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, entry] of this.entries) {
      if (entry.expires <= now) this.dropEntry(id);
    }
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.dropEntry(oldest.value);
    }
  }
}

/** Text blocks joined the way the stream hands them to the client */
export function joinText(content: ApiContentBlock[]): string {
  return content
    .filter((b) => b.type === "text")
    .map((b) => (b as { text: string }).text)
    .join("\n\n");
}
