import fs from 'node:fs';
import { GoogleGenAI } from '@google/genai';

export interface VisualLocateResult {
  found: boolean;
  targetName: string;
  elementType: string;
  x: number | null;
  y: number | null;
  normalized: { x: number; y: number } | null;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
}

/**
 * Visual Computer-Use Fallback Engine (JARVIS V6.0).
 * Used ONLY when Windows UI Automation / semantic APIs cannot locate a visible control.
 * Sends a fresh authorized screenshot to Gemini Vision and maps normalized 0-1000 coords
 * strictly onto real DPI-aware screen bounds. Never fabricates coordinates.
 */
export async function locateVisualTarget(params: {
  apiKey: string;
  model?: string;
  screenshotPath: string;
  targetDescription: string;
  screenWidth: number;
  screenHeight: number;
  originX?: number;
  originY?: number;
}): Promise<VisualLocateResult> {
  if (!fs.existsSync(params.screenshotPath)) {
    return {
      found: false,
      targetName: params.targetDescription,
      elementType: 'unknown',
      x: null,
      y: null,
      normalized: null,
      confidence: 'low',
      reason: `Screenshot file missing: ${params.screenshotPath}`,
    };
  }

  const imageBytes = fs.readFileSync(params.screenshotPath);
  const ai = new GoogleGenAI({ apiKey: params.apiKey });
  const model = params.model || 'gemini-3.5-flash-lite';

  const response = await ai.models.generateContent({
    model,
    contents: [
      {
        role: 'user',
        parts: [
          {
            inlineData: {
              mimeType: 'image/png',
              data: imageBytes.toString('base64'),
            },
          },
          {
            text:
              `Locate the visible UI element matching: "${params.targetDescription}". ` +
              'Return ONLY strict JSON: {"found":boolean,"elementType":"button|input|link|icon|tab|dialog|text|unknown","nx":0..1000,"ny":0..1000,"confidence":"high|medium|low","reason":"short factual reason"}. ' +
              'If the element is NOT clearly visible, set found=false, confidence="low", nx=null, ny=null. NEVER guess coordinates.',
          },
        ],
      },
    ],
    config: {
      temperature: 0,
      responseMimeType: 'application/json',
    },
  });

  const raw = (response.text ?? '').trim();
  try {
    const parsed = JSON.parse(raw) as {
      found?: boolean;
      elementType?: string;
      nx?: number | null;
      ny?: number | null;
      confidence?: string;
      reason?: string;
    };
    const confidence: 'high' | 'medium' | 'low' =
      parsed.confidence === 'high' || parsed.confidence === 'medium' || parsed.confidence === 'low'
        ? parsed.confidence
        : 'low';
    if (
      !parsed.found ||
      confidence === 'low' ||
      typeof parsed.nx !== 'number' ||
      typeof parsed.ny !== 'number' ||
      parsed.nx < 0 ||
      parsed.nx > 1000 ||
      parsed.ny < 0 ||
      parsed.ny > 1000
    ) {
      return {
        found: false,
        targetName: params.targetDescription,
        elementType: parsed.elementType || 'unknown',
        x: null,
        y: null,
        normalized: null,
        confidence,
        reason: parsed.reason || 'Target not confidently visible in screenshot.',
      };
    }
    const ox = params.originX ?? 0;
    const oy = params.originY ?? 0;
    const absX = Math.round(ox + (parsed.nx / 1000) * params.screenWidth);
    const absY = Math.round(oy + (parsed.ny / 1000) * params.screenHeight);
    return {
      found: true,
      targetName: params.targetDescription,
      elementType: parsed.elementType || 'unknown',
      x: absX,
      y: absY,
      normalized: { x: parsed.nx, y: parsed.ny },
      confidence,
      reason: parsed.reason || 'Located via Gemini Vision fallback.',
    };
  } catch {
    return {
      found: false,
      targetName: params.targetDescription,
      elementType: 'unknown',
      x: null,
      y: null,
      normalized: null,
      confidence: 'low',
      reason: 'Vision model returned unparseable JSON.',
    };
  }
}
