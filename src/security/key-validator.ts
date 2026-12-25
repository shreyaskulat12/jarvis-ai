import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';

export interface KeyValidationResult {
  ok: boolean;
  secretName: string;
  provider: 'gemini' | 'openai' | 'generic';
  detail: string;
}

/**
 * Validates a user's own BYOK API key against the provider API without ever logging or returning the key.
 */
export async function validateApiSecret(secretName: string, secretValue: string): Promise<KeyValidationResult> {
  const key = secretName.trim().toUpperCase();
  const value = secretValue.trim();

  if (!value) {
    return { ok: false, secretName: key, provider: 'generic', detail: 'Key is empty.' };
  }

  if (key === 'GEMINI_API_KEY') {
    try {
      const ai = new GoogleGenAI({ apiKey: value });
      const pager = await Promise.race([
        ai.models.list(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Validation timed out after 10s.')), 10000)),
      ]);
      let count = 0;
      for await (const _m of pager) {
        count++;
        if (count >= 5) break;
      }
      return { ok: count > 0, secretName: key, provider: 'gemini', detail: count > 0 ? 'Gemini API key verified successfully.' : 'Key accepted but returned no accessible models.' };
    } catch (err) {
      return { ok: false, secretName: key, provider: 'gemini', detail: `Gemini key validation failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  if (key === 'OPENAI_API_KEY') {
    try {
      const client = new OpenAI({ apiKey: value, timeout: 10000 });
      const models = await client.models.list();
      const count = Array.isArray(models.data) ? models.data.length : 0;
      return { ok: true, secretName: key, provider: 'openai', detail: `OpenAI API key verified (${count} models accessible).` };
    } catch (err) {
      return { ok: false, secretName: key, provider: 'openai', detail: `OpenAI key validation failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  return {
    ok: value.length >= 8,
    secretName: key,
    provider: 'generic',
    detail: value.length >= 8 ? 'Secret format looks valid (external server validates it on connect).' : 'Secret looks too short.',
  };
}
