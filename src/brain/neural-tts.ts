import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

export interface NeuralVoiceOption {
  id: string;
  label: string;
  locale: string;
  gender: 'Male' | 'Female';
}

export const NEURAL_VOICES: NeuralVoiceOption[] = [
  { id: 'auto', label: 'Voice: Auto Human (HI/MR/UK)', locale: 'auto', gender: 'Male' },
  { id: 'hi-IN-MadhurNeural', label: 'Voice: Madhur (Hindi Male)', locale: 'hi-IN', gender: 'Male' },
  { id: 'hi-IN-SwaraNeural', label: 'Voice: Swara (Hindi Female)', locale: 'hi-IN', gender: 'Female' },
  { id: 'en-GB-RyanNeural', label: 'Voice: Ryan (JARVIS UK Male)', locale: 'en-GB', gender: 'Male' },
  { id: 'en-IN-PrabhatNeural', label: 'Voice: Prabhat (Indian EN Male)', locale: 'en-IN', gender: 'Male' },
  { id: 'en-IN-NeerjaNeural', label: 'Voice: Neerja (Indian EN Female)', locale: 'en-IN', gender: 'Female' },
  { id: 'mr-IN-ManoharNeural', label: 'Voice: Manohar (Marathi Male)', locale: 'mr-IN', gender: 'Male' },
  { id: 'mr-IN-AarohiNeural', label: 'Voice: Aarohi (Marathi Female)', locale: 'mr-IN', gender: 'Female' },
  { id: 'en-US-AndrewMultilingualNeural', label: 'Voice: Andrew (Multilingual)', locale: 'en-US', gender: 'Male' },
];

const ALLOWED_VOICE_IDS = new Set(NEURAL_VOICES.map((v) => v.id));

export function escapeSsmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function pickNeuralVoice(
  text: string,
  language = 'auto',
  preferredVoice = 'auto'
): string {
  const hasDevanagari = /[\u0900-\u097F]/.test(text);
  const lang = (language || 'auto').toLowerCase();
  const pref = (preferredVoice || 'auto').trim();

  // If the user explicitly picked a valid voice:
  if (pref && pref !== 'auto' && ALLOWED_VOICE_IDS.has(pref)) {
    // Multilingual and Indic voices handle Devanagari directly; English-only voices cannot read Devanagari well
    const isDevanagariCapable =
      pref.startsWith('hi-') || pref.startsWith('mr-') || pref.includes('Multilingual');
    if (!hasDevanagari || isDevanagariCapable) {
      return pref;
    }
    return lang.startsWith('mr') ? 'mr-IN-ManoharNeural' : 'hi-IN-MadhurNeural';
  }

  if (hasDevanagari) {
    return lang.startsWith('mr') ? 'mr-IN-ManoharNeural' : 'hi-IN-MadhurNeural';
  }
  if (lang.startsWith('hi')) {
    return 'en-IN-PrabhatNeural';
  }
  return 'en-GB-RyanNeural';
}

/**
 * Free Human-Like Neural TTS engine powered by Microsoft Edge Read Aloud voices.
 * Reuses a persistent client, escapes SSML safely, caches frequent short phrases
 * (like wake acknowledgments) for 0ms playback, and cleans up on shutdown.
 */
export class NeuralTtsEngine {
  private client: MsEdgeTTS | null = null;
  private activeVoice: string | null = null;
  private readonly cache = new Map<string, Buffer>();
  private readonly maxCacheEntries = 48;
  private queue: Promise<unknown> = Promise.resolve();

  private async ensureVoice(voice: string): Promise<MsEdgeTTS> {
    if (!this.client) {
      this.client = new MsEdgeTTS({
        connectionTimeoutMs: 10000,
        synthesisTimeoutMs: 14000,
      });
      this.activeVoice = null;
    }
    if (this.activeVoice !== voice) {
      await this.client.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      this.activeVoice = voice;
    }
    return this.client;
  }

  private async runOnce(voice: string, text: string): Promise<Buffer> {
    const client = await this.ensureVoice(voice);
    const { audioStream } = client.toStream(escapeSsmlText(text));
    const chunks: Buffer[] = [];
    for await (const chunk of audioStream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const buf = Buffer.concat(chunks);
    if (buf.length < 256) {
      throw new Error('Neural TTS returned empty audio stream.');
    }
    return buf;
  }

  async synthesize(params: {
    text: string;
    language?: string;
    voice?: string;
  }): Promise<{ audioBase64: string; mimeType: string; voice: string; cached: boolean }> {
    const cleanText = String(params.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!cleanText) {
      throw new Error('Cannot synthesize empty text.');
    }
    const selectedVoice = pickNeuralVoice(cleanText, params.language, params.voice);
    const cacheKey = `${selectedVoice}|${cleanText}`;
    const hit = this.cache.get(cacheKey);
    if (hit) {
      return {
        audioBase64: hit.toString('base64'),
        mimeType: 'audio/mpeg',
        voice: selectedVoice,
        cached: true,
      };
    }

    // Serialize WebSocket calls on the shared client so concurrent utterances never corrupt streams
    const run = this.queue.then(async () => {
      try {
        return await this.runOnce(selectedVoice, cleanText);
      } catch {
        this.close();
        return await this.runOnce(selectedVoice, cleanText);
      }
    });
    this.queue = run.catch(() => {});
    const buf = await run;

    if (cleanText.length <= 160) {
      if (this.cache.size >= this.maxCacheEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(cacheKey, buf);
    }

    return {
      audioBase64: buf.toString('base64'),
      mimeType: 'audio/mpeg',
      voice: selectedVoice,
      cached: false,
    };
  }

  close(): void {
    try {
      this.client?.close();
    } catch {
      // ignore close errors
    }
    this.client = null;
    this.activeVoice = null;
  }
}
