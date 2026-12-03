#!/usr/bin/env node
/**
 * transcribe-server — a Live Transcript bridge (Foundry VTT module) backed by OpenAI.
 *
 * Two transports, both on the same port:
 *
 * 1. Segment mode (the module's "Local Service" engine, see docs/service-api.md):
 *      GET  /events                      SSE: hello, session.started, session.stopped, transcript.final, error
 *      POST /session/start               {engine, language, prompt}
 *      POST /segment?seq=N&mime=...      a complete audio recording (webm/opus, ogg/opus, mp4) per request
 *      POST /session/stop
 *    Each segment is forwarded to POST /v1/audio/transcriptions (gpt-transcribe).
 *
 * 2. Streaming mode (the module's "Local Service (streaming)" engine):
 *      WS   /stream                      first message {type:"session.start", language, prompt, sampleRate},
 *                                        then binary PCM16 mono frames; server sends JSON events
 *                                        session.started, transcript.partial, transcript.final, error, session.stopped
 *    Audio is relayed to the OpenAI Realtime API transcription session (gpt-live-transcribe),
 *    which detects turns itself and streams partial text while the GM is still speaking.
 *
 * The module's "Phrase hints" setting becomes prompt + keywords; the selected language a language hint.
 *
 * Config (env or ./.env): OPENAI_API_KEY (required), LT_PORT (8798), LT_OPENAI_MODEL (gpt-transcribe),
 * LT_OPENAI_LIVE_MODEL (gpt-live-transcribe), LT_LIVE_DELAY (low|medium|high), LT_OPENAI_BASE_URL, LT_LOG_FILE.
 */

import http from "node:http";
import { createHash } from "node:crypto";
import { readFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = join(HERE, "..");

// --- config -----------------------------------------------------------------

loadDotEnv(join(PKG_DIR, ".env"));

const PORT = Number(process.env.LT_PORT || 8798);
const MODEL = process.env.LT_OPENAI_MODEL || "gpt-transcribe";
const LIVE_MODEL = process.env.LT_OPENAI_LIVE_MODEL || "gpt-live-transcribe";
const LIVE_DELAY = process.env.LT_LIVE_DELAY || "medium";
const BASE_URL = (process.env.LT_OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
const API_KEY = process.env.OPENAI_API_KEY || "";
const LOG_FILE = process.env.LT_LOG_FILE || join(homedir(), ".claude", "live-transcript-bridge.log");
const MAX_SEGMENT_BYTES = 25 * 1024 * 1024; // OpenAI upload limit
const OPENAI_TIMEOUT_MS = Number(process.env.LT_OPENAI_TIMEOUT_MS || 60000);
const LIVE_RATE = 24000; // the module streams PCM16 mono at this rate
const DEBUG = /^(1|true|yes)$/i.test(process.env.LT_DEBUG || "");
// LT_DUMP_AUDIO=1 writes the PCM received in streaming mode to <log dir>/lt-audio-<session>.pcm
// (s16le mono 24 kHz) so a bad transcript can be traced to bad audio.
const DUMP_AUDIO = /^(1|true|yes)$/i.test(process.env.LT_DUMP_AUDIO || "");
// gpt-live-transcribe streams partial words but never closes a phrase by itself (it rejects
// server VAD), so the bridge commits the audio buffer on pauses it detects in the PCM stream.
const VAD_THRESHOLD = Number(process.env.LT_VAD_THRESHOLD || 250); // RMS of int16 samples counted as speech
const VAD_SILENCE_MS = Number(process.env.LT_VAD_SILENCE_MS || 1300); // pause that ends a phrase
const MAX_TURN_MS = Number(process.env.LT_MAX_TURN_MS || 30000); // force a line break in monologues (at the next quieter chunk)
// The streaming model commits the first words of a phrase with little context and gets
// them wrong far more often than the file model does on the same audio. Two mitigations:
// a standing context sentence in the transcription prompt (LT_CONTEXT, per language),
// and LT_REFINE=1: after each pause the committed audio is re-transcribed with the file
// model and the line is replaced via a transcript.update event (about +$0.27/h).
const REFINE = !/^(0|false|no)$/i.test(process.env.LT_REFINE || "1");
const CONTEXT = process.env.LT_CONTEXT || "";
const DEFAULT_CONTEXT = {
  ru: "Ведущий настольной ролевой игры (D&D) описывает сцену и говорит за персонажей в фэнтези-мире.",
  en: "A game master of a tabletop role-playing game (D&D) narrates scenes and voices characters in a fantasy world.",
};
function contextFor(code) { return CONTEXT || DEFAULT_CONTEXT[code] || DEFAULT_CONTEXT.en; }
// Generic tabletop vocabulary sent as keywords with every session (the GM's own Phrase
// hints come first). Both models mishear ordinary genre words without it ("таверны" ->
// "наверное"). Override with LT_KEYWORDS (comma-separated), empty string disables.
const DEFAULT_KEYWORDS = {
  ru: "таверна, трактир, гном, эльф, орк, гоблин, хоббит, дварф, тролль, огр, дракон, лич, нежить, скелет, зомби, маг, жрец, паладин, плут, следопыт, варвар, бард, колдун, чародей, друид, монах, воин, заклинание, свиток, зелье, посох, кинжал, меч, щит, доспех, арбалет, подземелье, темница, храм, алтарь, руины, пещера, крипта, башня, замок, крепость, караван, трактирщик, стражник, разбойник, купец, староста, бросок, спасбросок, инициатива, урон, хиты, класс доспеха",
  en: "tavern, inn, gnome, elf, orc, goblin, halfling, dwarf, troll, ogre, dragon, lich, undead, skeleton, zombie, wizard, cleric, paladin, rogue, ranger, barbarian, bard, warlock, sorcerer, druid, monk, fighter, spell, scroll, potion, staff, dagger, sword, shield, armor, crossbow, dungeon, temple, altar, ruins, cave, crypt, tower, castle, keep, caravan, innkeeper, guard, bandit, merchant, saving throw, initiative, damage, hit points, armor class",
};
function keywordsFor(code, hints) {
  const base = process.env.LT_KEYWORDS !== undefined ? process.env.LT_KEYWORDS : (DEFAULT_KEYWORDS[code] || DEFAULT_KEYWORDS.en);
  const seen = new Set();
  const out = [];
  for (const kw of [...splitKeywords(hints), ...splitKeywords(base)]) {
    const k = kw.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(kw); }
  }
  return out.slice(0, 100);
}
function wavHeader(pcmBytes, rate) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcmBytes, 4); h.write("WAVE", 8);
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcmBytes, 40);
  return h;
}

function loadDotEnv(path) {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.error(line);
  try { mkdirSync(dirname(LOG_FILE), { recursive: true }); appendFileSync(LOG_FILE, line + "\n"); } catch {}
}

if (!API_KEY) {
  log("OPENAI_API_KEY is not set (env or ./.env). Transcription requests will fail with 503.");
}

// --- shared helpers ---------------------------------------------------------

const ENGINE_ID = "openai";
const LIVE_ENGINE_ID = "openai-live";

function sessionId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// "en-US" -> "en"; "browser-default"/"" -> none
function languageCode(hint) {
  const s = String(hint || "").trim();
  if (!s || /^browser/i.test(s)) return "";
  const m = s.match(/^([a-zA-Z]{2,3})(?:[-_]|$)/);
  return m ? m[1].toLowerCase() : "";
}

// "Phrase hints" is a free-form, usually comma- or newline-separated list of campaign terms.
function splitKeywords(prompt) {
  return String(prompt || "")
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter((s) => s && s.length <= 50)
    .slice(0, 100);
}

function errorText(e) {
  return String(e?.message || e) + (e?.cause?.message ? ` (${e.cause.message})` : "");
}

// =============================================================================
// Segment mode (SSE + POST /segment)
// =============================================================================

const state = {
  session: null, // { id, engine, language, prompt, keywords, languages, active, startedAt }
  clients: new Set(), // SSE responses
  inFlight: 0,
  lastError: "",
};

function sendEvent(name, data) {
  const payload = `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
  for (const res of state.clients) {
    try { res.write(payload); } catch { state.clients.delete(res); }
  }
}

function publicSession() {
  if (!state.session) return null;
  const { id, engine, language, active, startedAt } = state.session;
  return { id, engine, language, active, startedAt };
}

async function transcribeSegment(buf, mime, seq) {
  const ext = mime.includes("ogg") ? "ogg" : mime.includes("mp4") ? "mp4" : mime.includes("wav") ? "wav" : "webm";
  const form = new FormData();
  form.append("model", MODEL);
  form.append("file", new Blob([buf], { type: mime || "application/octet-stream" }), `segment-${seq}.${ext}`);
  form.append("response_format", "json");
  const s = state.session;
  if (s?.prompt) form.append("prompt", s.prompt);
  for (const kw of s?.keywords || []) form.append("keywords[]", kw);
  for (const lang of s?.languages || []) form.append("languages[]", lang);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), OPENAI_TIMEOUT_MS);
  try {
    const r = await fetch(`${BASE_URL}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}` },
      body: form,
      signal: ctrl.signal,
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`OpenAI ${r.status}: ${text.slice(0, 300)}`);
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`OpenAI returned non-JSON: ${text.slice(0, 200)}`); }
    return { text: String(json.text || "").trim(), raw: json };
  } finally {
    clearTimeout(timer);
  }
}

// Segments are transcribed concurrently but delivered to Foundry in seq order so
// the transcript reads correctly even when a later segment finishes first.
const delivery = { next: 1, buffer: new Map() };

function deliver(seq, result) {
  delivery.buffer.set(seq, result);
  while (delivery.buffer.has(delivery.next)) {
    const r = delivery.buffer.get(delivery.next);
    delivery.buffer.delete(delivery.next);
    if (r.text) {
      sendEvent("transcript.final", {
        session_id: state.session?.id || "",
        seq: delivery.next,
        engine: ENGINE_ID,
        text: r.text,
        meta: { language: state.session?.language || "", model: MODEL, ...(r.raw?.languages ? { detected: r.raw.languages } : {}) },
      });
    }
    delivery.next++;
  }
}

// =============================================================================
// Streaming mode (WS /stream  <->  OpenAI Realtime transcription session)
// =============================================================================

// A tiny RFC 6455 server (text/binary/ping/pong/close, fragmentation of a single message);
// enough for one trusted local client, and it keeps the bridge dependency-free.
class WsConn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frag = null; // { opcode, chunks }
    this.closed = false;
    this.onmessage = null; // (data: Buffer, isBinary: boolean)
    this.onclose = null;
    socket.on("data", (d) => this.#feed(d));
    socket.on("close", () => this.#closed());
    socket.on("error", () => this.#closed());
    socket.setNoDelay?.(true);
  }

  static accept(key) {
    return createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  }

  #closed() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }

  #feed(data) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (masked && this.buf.length < off + 4) return;
      const mask = masked ? this.buf.subarray(off, off + 4) : null;
      if (masked) off += 4;
      if (this.buf.length < off + len) return;
      const payload = Buffer.from(this.buf.subarray(off, off + len));
      this.buf = this.buf.subarray(off + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];

      if (opcode === 0x8) { this.close(1000); return; }
      if (opcode === 0x9) { this.#send(0xa, payload); continue; }
      if (opcode === 0xa) continue;

      if (opcode === 0x0) {
        if (!this.frag) continue;
        this.frag.chunks.push(payload);
        if (fin) { const f = this.frag; this.frag = null; this.onmessage?.(Buffer.concat(f.chunks), f.opcode === 0x2); }
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) this.onmessage?.(payload, opcode === 0x2);
        else this.frag = { opcode, chunks: [payload] };
      }
    }
  }

  #send(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length;
    let head;
    if (len < 126) head = Buffer.from([0x80 | opcode, len]);
    else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
    this.socket.write(Buffer.concat([head, payload]));
  }

  sendJson(obj) { this.#send(0x1, Buffer.from(JSON.stringify(obj), "utf8")); }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    const r = Buffer.from(reason, "utf8");
    const p = Buffer.alloc(2 + r.length); p.writeUInt16BE(code, 0); r.copy(p, 2);
    try { this.#send(0x8, p); } catch {}
    this.socket.end();
    this.#closed();
  }
}

const live = { sessions: new Set() };

class LiveSession {
  constructor(conn) {
    this.conn = conn;
    this.id = sessionId();
    this.seq = 0;
    this.language = "";
    this.prompt = "";
    this.keywords = [];
    this.languages = [];
    this.sampleRate = LIVE_RATE;
    this.started = false;
    this.stopping = false;
    this.upstream = null;
    this.upstreamReady = false;
    this.partials = new Map(); // item_id -> accumulated text
    this.pendingAudio = []; // base64 chunks buffered while (re)connecting
    this.bytesIn = 0;
    this.reconnects = 0;
    this.vad = { speechMs: 0, silenceMs: 0, turnMs: 0, open: false }; // open = uncommitted speech in the buffer
    this.stats = { frames: 0, speechFrames: 0, peak: 0, rmsSum: 0 };
    this.turnChunks = []; // PCM since the last commit (for refinement)
    this.committed = []; // PCM of committed turns waiting for their item_id (FIFO)
    this.turnAudio = new Map(); // item_id -> PCM buffer
    this.dumpPath = DUMP_AUDIO ? join(dirname(LOG_FILE), `lt-audio-${this.id}.pcm`) : "";
    live.sessions.add(this);
    conn.onmessage = (data, isBinary) => this.#onClient(data, isBinary);
    conn.onclose = () => this.#stop("client disconnected");
  }

  send(obj) { this.conn.sendJson({ session_id: this.id, engine: LIVE_ENGINE_ID, ...obj }); }

  #onClient(data, isBinary) {
    if (isBinary) {
      if (!this.started) return;
      this.bytesIn += data.length;
      if (this.dumpPath) { try { appendFileSync(this.dumpPath, data); } catch {} }
      this.#sendAudio(data);
      return;
    }
    let msg;
    try { msg = JSON.parse(data.toString("utf8")); } catch { return; }
    if (msg.type === "session.start") return this.#start(msg);
    if (msg.type === "session.stop") {
      // flush the last phrase, give OpenAI a moment to finalize it, then close
      this.#commit("stop");
      setTimeout(() => this.#stop("stopped by client"), this.vad.open || this.partials.size ? 1500 : 0);
      this.vad.open = false;
    }
  }

  #start(msg) {
    if (this.started) return;
    if (!API_KEY) {
      this.send({ type: "error", error: "OPENAI_API_KEY is not configured on the bridge" });
      this.conn.close(1011, "no api key");
      return;
    }
    this.started = true;
    this.language = String(msg.language || "").trim();
    const hints = String(msg.prompt || "").trim();
    const code = languageCode(this.language);
    this.languages = code ? [code] : [];
    this.keywords = keywordsFor(code, hints);
    this.prompt = [contextFor(code), hints].filter(Boolean).join(" ");
    const rate = Number(msg.sampleRate || LIVE_RATE);
    if (rate !== LIVE_RATE) {
      this.send({ type: "error", error: `unsupported sampleRate ${rate}; stream PCM16 mono at ${LIVE_RATE} Hz` });
      this.conn.close(1003, "bad sample rate");
      return;
    }
    log(`live ${this.id} started: model=${LIVE_MODEL} delay=${LIVE_DELAY} language=${this.language || "-"} keywords=${this.keywords.length} client=${JSON.stringify(msg.client || {})}`);
    this.#connectUpstream();
  }

  #connectUpstream() {
    const ws = new WebSocket(`${BASE_URL.replace(/^http/, "ws")}/realtime?intent=transcription`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    this.upstream = ws;
    this.upstreamReady = false;
    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: "session.update",
        session: {
          type: "transcription",
          audio: {
            input: {
              format: { type: "audio/pcm", rate: LIVE_RATE },
              transcription: {
                model: LIVE_MODEL,
                ...(this.prompt ? { prompt: this.prompt } : {}),
                ...(this.keywords.length ? { keywords: this.keywords } : {}),
                ...(this.languages.length ? { languages: this.languages } : {}),
                delay: LIVE_DELAY,
              },
              // gpt-live-transcribe decides turn boundaries itself and rejects server VAD
              turn_detection: null,
            },
          },
        },
      }));
    };
    ws.onmessage = (ev) => this.#onUpstream(ev.data);
    ws.onerror = (ev) => log(`live ${this.id} upstream error: ${ev.message || ev.error?.message || "unknown"}`);
    ws.onclose = (ev) => {
      if (this.upstream !== ws) return;
      this.upstream = null;
      this.upstreamReady = false;
      if (this.stopping) return;
      log(`live ${this.id} upstream closed (${ev.code} ${ev.reason || ""})`);
      // Session expired or network blip while the GM is still talking: reconnect transparently.
      if (this.reconnects++ < 20) {
        this.send({ type: "status", status: "reconnecting" });
        setTimeout(() => { if (!this.stopping) this.#connectUpstream(); }, Math.min(500 * this.reconnects, 5000));
      } else {
        this.send({ type: "error", error: `OpenAI session closed (${ev.code} ${ev.reason || ""}) and reconnect limit reached` });
        this.#stop("upstream gone");
      }
    };
  }

  #sendAudio(pcm) {
    const b64 = pcm.toString("base64");
    if (this.upstreamReady) {
      this.upstream.send(JSON.stringify({ type: "input_audio_buffer.append", audio: b64 }));
      if (REFINE) this.turnChunks.push(pcm);
      this.#trackTurn(pcm);
    } else {
      // keep ~10 s of audio while (re)connecting; the rest is dropped rather than growing without bound
      this.pendingAudio.push(b64);
      if (this.pendingAudio.length > 100) this.pendingAudio.shift();
    }
  }

  // Energy-based pause detection on the PCM we relay; commits the buffer so OpenAI
  // finalizes the phrase (transcription.completed) and starts a new item.
  #trackTurn(pcm) {
    const samples = pcm.length >> 1;
    if (!samples) return;
    let sum = 0, peak = 0;
    for (let i = 0; i < pcm.length; i += 2) { const s = pcm.readInt16LE(i); sum += s * s; const a = s < 0 ? -s : s; if (a > peak) peak = a; }
    const rms = Math.sqrt(sum / samples);
    const ms = (samples / LIVE_RATE) * 1000;
    const st = this.stats;
    st.frames++; st.rmsSum += rms; if (peak > st.peak) st.peak = peak; if (rms >= VAD_THRESHOLD) st.speechFrames++;
    const v = this.vad;
    if (rms >= VAD_THRESHOLD) {
      v.speechMs += ms; v.silenceMs = 0; v.open = true;
    } else {
      v.silenceMs += ms;
    }
    if (v.open) v.turnMs += ms;
    const pause = v.open && v.silenceMs >= VAD_SILENCE_MS;
    const tooLong = v.open && v.turnMs >= MAX_TURN_MS && rms < VAD_THRESHOLD;
    if (pause || tooLong) this.#commit(pause ? "pause" : "max turn");
  }

  #commit(why) {
    const v = this.vad;
    if (!v.open || !this.upstreamReady) return;
    v.open = false; v.turnMs = 0; v.speechMs = 0;
    if (DEBUG) log(`live ${this.id} commit (${why})`);
    if (REFINE) this.committed.push(Buffer.concat(this.turnChunks.splice(0)));
    this.upstream.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
  }

  #onUpstream(raw) {
    let ev;
    try { ev = JSON.parse(raw); } catch { return; }
    const t = ev.type || "";
    if (DEBUG) log(`live ${this.id} <- ${String(raw).slice(0, 400)}`);
    if (t === "transcription_session.created" || t === "session.created") return;
    if (t === "transcription_session.updated" || t === "session.updated") {
      this.upstreamReady = true;
      this.reconnects = 0;
      for (const b64 of this.pendingAudio.splice(0)) this.upstream.send(JSON.stringify({ type: "input_audio_buffer.append", audio: b64 }));
      this.send({ type: "session.started", session: { id: this.id, engine: LIVE_ENGINE_ID, language: this.language, active: true, model: LIVE_MODEL } });
      return;
    }
    if (t === "conversation.item.input_audio_transcription.delta") {
      const acc = (this.partials.get(ev.item_id) || "") + String(ev.delta || "");
      this.partials.set(ev.item_id, acc);
      this.send({ type: "transcript.partial", item_id: ev.item_id, text: acc.trim() });
      return;
    }
    if (t === "conversation.item.input_audio_transcription.completed") {
      this.partials.delete(ev.item_id);
      const text = String(ev.transcript || "").trim();
      if (text) {
        const seq = ++this.seq;
        log(`live ${this.id} #${seq}: ${text.slice(0, 80).replace(/\n/g, " ")}`);
        this.send({
          type: "transcript.final", seq, item_id: ev.item_id, text,
          meta: { language: this.language, model: LIVE_MODEL, ...(ev.languages ? { detected: ev.languages } : {}) },
          ts: new Date().toISOString(),
        });
        if (REFINE) this.#refine(ev.item_id, seq, text);
      }
      this.turnAudio.delete(ev.item_id);
      return;
    }
    if (t === "conversation.item.input_audio_transcription.failed") {
      this.partials.delete(ev.item_id);
      log(`live ${this.id} transcription failed: ${JSON.stringify(ev.error || ev).slice(0, 200)}`);
      this.send({ type: "error", error: `transcription failed: ${ev.error?.message || "unknown"}` });
      return;
    }
    if (t === "input_audio_buffer.speech_started") { this.send({ type: "status", status: "speech" }); return; }
    if (t === "input_audio_buffer.speech_stopped") { this.send({ type: "status", status: "silence" }); return; }
    if (t === "input_audio_buffer.committed") {
      if (REFINE && ev.item_id && this.committed.length) this.turnAudio.set(ev.item_id, this.committed.shift());
      return;
    }
    if (t === "input_audio_buffer.cleared" || t === "conversation.item.added" || t === "conversation.item.done") return;
    if (t === "error") {
      log(`live ${this.id} OpenAI error: ${JSON.stringify(ev.error || ev).slice(0, 300)}`);
      this.send({ type: "error", error: ev.error?.message || "OpenAI error" });
      return;
    }
    // everything else (input_audio_buffer.committed, conversation.item.added, ...) is noise for us
  }

  // Re-transcribe the committed turn with the file model; replace the line if it differs.
  async #refine(itemId, seq, streamed) {
    const pcm = this.turnAudio.get(itemId);
    if (!pcm || pcm.length < LIVE_RATE) return; // < 0.5 s: nothing to gain
    const wav = Buffer.concat([wavHeader(pcm.length, LIVE_RATE), pcm]);
    const form = new FormData();
    form.append("model", MODEL);
    form.append("file", new Blob([wav], { type: "audio/wav" }), `turn-${seq}.wav`);
    form.append("response_format", "json");
    if (this.prompt) form.append("prompt", this.prompt);
    for (const kw of this.keywords) form.append("keywords[]", kw);
    for (const lang of this.languages) form.append("languages[]", lang);
    const t0 = Date.now();
    try {
      const r = await fetch(`${BASE_URL}/audio/transcriptions`, {
        method: "POST", headers: { Authorization: `Bearer ${API_KEY}` }, body: form,
        signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
      });
      const body = await r.text();
      if (!r.ok) throw new Error(`OpenAI ${r.status}: ${body.slice(0, 200)}`);
      const refined = String(JSON.parse(body).text || "").trim();
      if (refined && refined !== streamed) {
        log(`live ${this.id} #${seq} refined in ${Date.now() - t0}ms: ${refined.slice(0, 80).replace(/\n/g, " ")}`);
        this.send({ type: "transcript.update", seq, item_id: itemId, text: refined, meta: { model: MODEL } });
      }
    } catch (e) {
      log(`live ${this.id} #${seq} refine failed: ${errorText(e)}`);
    }
  }

  #stop(reason) {
    if (this.stopping) return;
    this.stopping = true;
    live.sessions.delete(this);
    const st = this.stats;
    const audioInfo = st.frames
      ? `, level: mean rms ${(st.rmsSum / st.frames).toFixed(0)}, peak ${st.peak}/32767, ${Math.round((100 * st.speechFrames) / st.frames)}% frames above VAD threshold ${VAD_THRESHOLD}`
      : "";
    log(`live ${this.id} stopped (${reason}): ${this.seq} lines, ${(this.bytesIn / (LIVE_RATE * 2)).toFixed(0)} s of audio${audioInfo}${this.dumpPath ? `, audio dump ${this.dumpPath}` : ""}`);
    try { this.upstream?.close(1000, "session stopped"); } catch {}
    this.upstream = null;
    try { this.send({ type: "session.stopped", session: { id: this.id, engine: LIVE_ENGINE_ID, active: false } }); } catch {}
    this.conn.close(1000, "session stopped");
  }
}

// =============================================================================
// HTTP
// =============================================================================

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error(`body exceeds ${limit} bytes`)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  cors(res);
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  try {
    if (req.method === "GET" && (path === "/" || path === "/health")) {
      return sendJson(res, 200, {
        ok: true, service: "live-transcript-bridge", engine: ENGINE_ID, model: MODEL, liveModel: LIVE_MODEL,
        configured: Boolean(API_KEY), session: publicSession(), inFlight: state.inFlight,
        clients: state.clients.size, liveSessions: live.sessions.size, lastError: state.lastError || undefined,
      });
    }

    if (req.method === "GET" && path === "/engines") {
      return sendJson(res, 200, {
        ok: true,
        engines: [
          { id: ENGINE_ID, label: `OpenAI ${MODEL} (segments)`, default: true },
          { id: LIVE_ENGINE_ID, label: `OpenAI ${LIVE_MODEL} (streaming, WS /stream)` },
        ],
      });
    }

    if (req.method === "GET" && path === "/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(": connected\n\n");
      state.clients.add(res);
      res.write(`event: hello\ndata: ${JSON.stringify({ type: "hello", service: "live-transcript-bridge", engine: ENGINE_ID, model: MODEL, session: publicSession() })}\n\n`);
      const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 20000);
      req.on("close", () => { clearInterval(ping); state.clients.delete(res); });
      return;
    }

    if (req.method === "POST" && path === "/session/start") {
      if (!API_KEY) return sendJson(res, 503, { ok: false, error: "OPENAI_API_KEY is not configured on the bridge" });
      let p = {};
      try { p = JSON.parse((await readBody(req, 64 * 1024)).toString("utf8") || "{}"); } catch {}
      const language = String(p.language || "").trim();
      const prompt = String(p.prompt || "").trim();
      const code = languageCode(language);
      state.session = {
        id: sessionId(),
        engine: ENGINE_ID,
        language,
        prompt,
        keywords: keywordsFor(code, prompt),
        languages: code ? [code] : [],
        active: true,
        startedAt: new Date().toISOString(),
      };
      delivery.next = 1;
      delivery.buffer.clear();
      state.lastError = "";
      log(`session ${state.session.id} started: model=${MODEL} language=${language || "-"} keywords=${state.session.keywords.length}`);
      sendEvent("session.started", { session_id: state.session.id, session: publicSession() });
      return sendJson(res, 200, { ok: true, session: publicSession() });
    }

    if (req.method === "POST" && path === "/segment") {
      if (!API_KEY) return sendJson(res, 503, { ok: false, error: "OPENAI_API_KEY is not configured on the bridge" });
      if (!state.session?.active) return sendJson(res, 409, { ok: false, error: "no active session (POST /session/start first)" });
      const seq = Number(url.searchParams.get("seq") || 0);
      const mime = (url.searchParams.get("mime") || req.headers["content-type"] || "").split(";")[0].trim();
      const buf = await readBody(req, MAX_SEGMENT_BYTES);
      if (!buf.length) return sendJson(res, 400, { ok: false, error: "empty segment" });
      const sid = state.session.id;
      state.inFlight++;
      sendJson(res, 200, { ok: true, seq, bytes: buf.length });
      const t0 = Date.now();
      transcribeSegment(buf, mime, seq)
        .then((r) => {
          if (state.session?.id !== sid) return; // session changed while in flight
          log(`seq=${seq} ${buf.length}B -> ${r.text.length} chars in ${Date.now() - t0}ms${r.text ? ": " + r.text.slice(0, 80).replace(/\n/g, " ") : " (silence)"}`);
          deliver(seq, r);
        })
        .catch((e) => {
          state.lastError = errorText(e);
          log(`seq=${seq} failed: ${state.lastError}`);
          if (state.session?.id === sid) {
            sendEvent("error", { session_id: sid, seq, engine: ENGINE_ID, error: state.lastError });
            deliver(seq, { text: "" }); // keep ordering moving past the failed segment
          }
        })
        .finally(() => { state.inFlight--; });
      return;
    }

    if (req.method === "POST" && path === "/session/stop") {
      const s = state.session;
      if (s) {
        s.active = false;
        log(`session ${s.id} stopped (${state.inFlight} segments still in flight)`);
        sendEvent("session.stopped", { session_id: s.id, session: publicSession() });
      }
      return sendJson(res, 200, { ok: true, session: publicSession() });
    }

    sendJson(res, 404, { ok: false, error: `unknown route ${req.method} ${path}` });
  } catch (e) {
    log(`${req.method} ${path} failed: ${errorText(e)}`);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: errorText(e) });
  }
});

// WS /stream: handshake by hand, then hand the socket to a LiveSession.
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://localhost");
  const key = req.headers["sec-websocket-key"];
  if (url.pathname.replace(/\/+$/, "") !== "/stream" || !key || !/websocket/i.test(req.headers.upgrade || "")) {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${WsConn.accept(key)}\r\n\r\n`,
  );
  const conn = new WsConn(socket);
  if (head?.length) socket.emit("data", head);
  new LiveSession(conn);
});

server.on("error", (err) => {
  log(`HTTP server: ${err}. Port ${PORT} already in use?`);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () =>
  log(`Live Transcript bridge listening on http://127.0.0.1:${PORT} (segments=${MODEL}, streaming=${LIVE_MODEL}, key=${API_KEY ? "set" : "MISSING"})`));

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { log(`${sig}: shutting down`); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1000).unref(); });
}
