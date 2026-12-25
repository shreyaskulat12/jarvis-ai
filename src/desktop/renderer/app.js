import { JarvisCore } from './jarvis-core.js';

const api = window.jarvisAPI;

let snapshot = null;
let coreMotionPaused = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let activeApprovalRequest = null;
let voiceState = {
  micActive: false,
  recordingMode: null, // 'whisper' | 'vad_wake' | 'webspeech' | null
  wakeWordActive: false,
  checkingWake: false,
  vadTimer: null,
  vadRecorder: null,
  vadStream: null,
  vadChunks: [],
  noiseFloor: 0.012,
  lastWakeCheckAt: 0,
  ttsEnabled: true,
  language: 'auto',
  recognition: null,
  mediaRecorder: null,
  recordedChunks: [],
  silenceTimer: null,
  heardSpeech: false,
  audioCtx: null,
  analyser: null,
  micStream: null,
  speaking: false,
};

const recentToasts = new Map();

const chatMessages = [
  {
    role: 'assistant',
    content: 'जी सर, मैं आपकी सेवा में हाज़िर हूँ। बस **"Hey Jarvis"** या **"Jarvis"** बोलिए — माइक अपने-आप तैयार है।',
    mode: 'gemini',
    timestamp: new Date().toISOString(),
    serversUsed: [],
    toolsUsed: [],
  },
];

// ==================== HELPERS ====================
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'hidden') node.hidden = Boolean(v);
    else if (k === 'checked') node.checked = Boolean(v);
    else if (k === 'disabled') node.disabled = Boolean(v);
    else if (k.startsWith('data')) node.setAttribute(k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`), String(v));
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child == null) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function showToast(message, level = 'info') {
  const now = Date.now();
  const last = recentToasts.get(message) ?? 0;
  if (now - last < 6000) return; // Dedupe identical toast spam
  recentToasts.set(message, now);

  const box = document.getElementById('toast-container');
  while (box.children.length >= 3) {
    box.firstElementChild.remove();
  }
  const node = el('div', {
    className: `toast ${level === 'warn' ? 'toast-warn' : level === 'error' ? 'toast-error' : ''}`,
    textContent: message,
  });
  box.appendChild(node);
  setTimeout(() => node.remove(), 5500);
}

function formatTime(iso) {
  if (!iso) return 'Never';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return iso;
  }
}

function riskChipClass(risk) {
  if (risk === 'high') return 'status-chip chip-danger';
  if (risk === 'moderate') return 'status-chip chip-warn';
  return 'status-chip chip-ok';
}

function stateChipClass(state) {
  if (state === 'connected') return 'status-chip chip-ok';
  if (state === 'auth_required') return 'status-chip chip-warn';
  if (state === 'error' || state === 'trust_blocked') return 'status-chip chip-danger';
  if (state === 'connecting' || state === 'reconnecting') return 'status-chip chip-cyan';
  return 'status-chip chip-muted';
}

// ==================== TABS ====================
function switchTab(tabId) {
  for (const btn of document.querySelectorAll('.hud-tab')) {
    const active = btn.dataset.tab === tabId;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  for (const view of document.querySelectorAll('.hud-view')) {
    view.hidden = view.id !== `view-${tabId}`;
  }
  if (tabId === 'security') {
    void refreshAuditLog();
  }
}

document.querySelectorAll('.hud-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
document.querySelectorAll('[data-nav-tab]').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.navTab));
});

// Close buttons for native <dialog>
document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const dlg = document.getElementById(btn.dataset.closeDialog);
    if (dlg) dlg.close();
  });
});

// Clean returnValue reset on dialog close (MWG guidance)
document.querySelectorAll('dialog').forEach((dlg) => {
  dlg.addEventListener('close', () => {
    dlg.returnValue = '';
  });
});

// ==================== GOLDEN HOLOGRAPHIC AI CORE & WAVEFORM ====================
const coreCanvas = document.getElementById('ai-core-canvas');
const jarvisCore = new JarvisCore(coreCanvas);
const waveCanvas = document.getElementById('waveform-canvas');
const waveCtx = waveCanvas.getContext('2d');
let corePhase = 0;

window.addEventListener('resize', () => {
  jarvisCore.resize();
});

function getVisualCoreState() {
  if (snapshot?.emergencyStopActive) return 'stopped';
  if (voiceState.speaking) return 'speaking';
  if (voiceState.micActive && voiceState.recordingMode !== 'vad_wake') return 'listening';
  const raw = snapshot?.coreState ?? 'idle';
  if (raw === 'understanding' || raw === 'planning' || raw === 'thinking') return 'thinking';
  if (raw === 'executing' || raw === 'verifying') return 'executing';
  if (raw === 'awaiting_approval' || snapshot?.pendingCaptcha) return 'awaiting_approval';
  if (raw === 'error') return 'error';
  return 'idle';
}

function getLiveAudioLevel() {
  if (!voiceState.analyser || !voiceState.micActive) return 0;
  const data = new Uint8Array(voiceState.analyser.frequencyBinCount);
  voiceState.analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const v = (data[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / data.length);
}

function drawWaveform() {
  const w = waveCanvas.width;
  const h = waveCanvas.height;
  waveCtx.clearRect(0, 0, w, h);

  waveCtx.strokeStyle = voiceState.speaking
    ? '#FFD27A'
    : voiceState.micActive
      ? '#FFB347'
      : 'rgba(255, 157, 36, 0.45)';
  waveCtx.lineWidth = 2;
  waveCtx.beginPath();

  if (voiceState.analyser && voiceState.micActive) {
    const data = new Uint8Array(voiceState.analyser.frequencyBinCount);
    voiceState.analyser.getByteTimeDomainData(data);
    const slice = w / data.length;
    for (let i = 0; i < data.length; i++) {
      const y = (data[i] / 128.0) * (h / 2);
      if (i === 0) waveCtx.moveTo(0, y);
      else waveCtx.lineTo(i * slice, y);
    }
  } else {
    const amp = voiceState.speaking ? 10 : coreMotionPaused ? 1 : 3.2;
    for (let x = 0; x <= w; x += 4) {
      const y = h / 2 + Math.sin(x * 0.08 + corePhase * 4) * amp * Math.sin((x / w) * Math.PI);
      if (x === 0) waveCtx.moveTo(x, y);
      else waveCtx.lineTo(x, y);
    }
  }
  waveCtx.stroke();
}

function animateHud() {
  // Pause expensive animations when window is minimized / hidden to save CPU & GPU
  if (!document.hidden) {
    const vState = getVisualCoreState();
    if (!coreMotionPaused) {
      corePhase += vState === 'executing' || vState === 'thinking' ? 0.045 : 0.014;
    }
    const audioLevel = getLiveAudioLevel();
    jarvisCore.draw({
      state: vState,
      audioLevel,
      speaking: voiceState.speaking,
      paused: coreMotionPaused,
    });
    drawWaveform();
  }
  requestAnimationFrame(animateHud);
}

// Live Date & Time Clock
function updateHudClock() {
  const clk = document.getElementById('hud-clock');
  if (!clk) return;
  const now = new Date();
  clk.textContent = `${now.toLocaleDateString([], { weekday: 'short', day: '2-digit', month: 'short' })} · ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
}
updateHudClock();
setInterval(updateHudClock, 1000);

// Frameless window controls & top settings shortcut
document.getElementById('btn-win-min')?.addEventListener('click', () => void api.windowMinimize?.());
document.getElementById('btn-win-max')?.addEventListener('click', () => void api.windowToggleMaximize?.());
document.getElementById('btn-win-close')?.addEventListener('click', () => void api.windowClose?.());
document.getElementById('btn-top-settings')?.addEventListener('click', () => switchTab('security'));

// Bottom text command bar connected to real backend orchestrator
document.getElementById('command-form')?.addEventListener('submit', (e) => {
  e.preventDefault();
  const input = document.getElementById('command-input');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  void sendUserMessage(text);
});

document.getElementById('btn-stop-exec')?.addEventListener('click', () => {
  ttsReqSeq++;
  if (currentAudioEl) { try { currentAudioEl.pause(); currentAudioEl = null; } catch { /* ignore */ } }
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  voiceState.speaking = false;
  if (snapshot?.activeTask) {
    void api.cancelTask();
    showToast('Task cancelled.', 'warn');
  } else {
    showToast('Speech interrupted.');
  }
});

const toggleMotionBtn = document.getElementById('btn-toggle-motion');
toggleMotionBtn.textContent = coreMotionPaused ? 'Play' : 'Pause';
toggleMotionBtn.addEventListener('click', () => {
  coreMotionPaused = !coreMotionPaused;
  toggleMotionBtn.textContent = coreMotionPaused ? 'Play' : 'Pause';
});

// ==================== VOICE / WAKE WORD / TTS (ENGLISH + HINDI) ====================
let wakeAutoStartAttempted = false;

function getWakeWords() {
  const defaults = [
    'hey jarvis', 'hi jarvis', 'hello jarvis', 'ok jarvis', 'jarvis', 'jarvish', 'jarvice', 'javis',
    'हे जार्विस', 'हे जारविस', 'है जार्विस', 'हेय जार्विस', 'हाय जार्विस', 'हेलो जार्विस',
    'जार्विस', 'जारविस', 'जारविश', 'जाविस', 'ज्यारवीश', 'ज्यार्विस', 'जर्वीश', 'जर्विस', 'जरविस',
  ];
  const list = snapshot?.config?.voice?.wakeWords;
  const merged = Array.isArray(list) && list.length > 0 ? Array.from(new Set([...list, ...defaults])) : defaults;
  // Sort longest first so "hey jarvis" matches before "jarvis"
  return merged.map((w) => w.toLowerCase()).sort((a, b) => b.length - a.length);
}

function encodeFloat32ToWav16k(chunks, sourceSampleRate) {
  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }

  // Downsample to 16 kHz mono for crisp, fast, tiny Gemini/OpenAI uploads
  const targetRate = 16000;
  let samples = merged;
  if (sourceSampleRate > targetRate) {
    const ratio = sourceSampleRate / targetRate;
    const outLen = Math.floor(merged.length / ratio);
    samples = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(merged.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        sum += merged[j];
        count += 1;
      }
      samples[i] = count > 0 ? sum / count : 0;
    }
  }

  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (pos, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let p = 44;
  for (let i = 0; i < samples.length; i++, p += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(p, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

function setWakeButtonState(active) {
  voiceState.wakeWordActive = active;
  const wb = document.getElementById('btn-wakeword');
  wb.textContent = active ? 'Wake: On' : 'Wake: Off';
  wb.classList.toggle('is-on', active);
}

function waitUntilSpeakingFinishes(maxWaitMs = 2500) {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (!voiceState.speaking || Date.now() - start >= maxWaitMs) {
        resolve();
        return;
      }
      setTimeout(check, 120);
    };
    setTimeout(check, 200);
  });
}

function playWakeChime() {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(990, ctx.currentTime + 0.14);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.24);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.25);
    setTimeout(() => { void ctx.close().catch(() => {}); }, 350);
  } catch {
    // ignore chime failures
  }
}

function extractWakeCommand(transcript) {
  const lower = transcript.toLowerCase();
  for (const w of getWakeWords()) {
    const idx = lower.indexOf(w);
    if (idx !== -1) {
      const cmd = transcript
        .slice(idx + w.length)
        .replace(/^[,.\-!?।:\s]+/, '')
        .trim();
      return { matched: true, wakeWord: w, command: cmd };
    }
  }
  return { matched: false, wakeWord: null, command: '' };
}

function getSelectedVoiceLang() {
  const sel = document.getElementById('voice-lang-select');
  return sel?.value || snapshot?.config?.voice?.language || 'auto';
}

function pickVoiceForText(text) {
  if (!('speechSynthesis' in window)) return null;
  const voices = window.speechSynthesis.getVoices() || [];
  if (voices.length === 0) return null;
  const isHindiText = /[\u0900-\u097F]/.test(text);
  const selected = getSelectedVoiceLang();
  if (isHindiText || selected === 'hi-IN') {
    return voices.find((v) => v.lang.toLowerCase().startsWith('hi')) || null;
  }
  if (selected === 'en-IN') {
    return voices.find((v) => v.lang.toLowerCase() === 'en-in') || voices.find((v) => v.lang.toLowerCase().startsWith('en')) || null;
  }
  return voices.find((v) => v.lang.toLowerCase() === 'en-in') || voices.find((v) => v.lang.toLowerCase().startsWith('en-gb')) || voices.find((v) => v.lang.toLowerCase().startsWith('en')) || null;
}

let currentAudioEl = null;

function transliterateDevanagariToRoman(input) {
  // Compact phonetic fallback so English/en-IN Windows SAPI voices can pronounce Hindi replies
  // aloud whenever no native hi-IN voice pack is installed (display text stays Devanagari!).
  const vowels = {
    'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo',
    'ऋ': 'ri', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au',
    'ऑ': 'o', 'ऍ': 'e',
  };
  const matras = {
    'ा': 'aa', 'ि': 'i', 'ी': 'ee', 'ु': 'u', 'ू': 'oo',
    'ृ': 'ri', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au',
    'ॉ': 'o', 'ॅ': 'e',
  };
  const consonants = {
    'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'ng',
    'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'ny',
    'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n',
    'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n',
    'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm',
    'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v',
    'श': 'sh', 'ष': 'sh', 'स': 's', 'ह': 'h',
    'क़': 'q', 'ख़': 'kh', 'ग़': 'gh', 'ज़': 'z', 'ड़': 'r', 'ढ़': 'rh', 'फ़': 'f',
  };
  const commonMap = [
    ['नमस्ते', 'namaste'],
    ['नमस्कार', 'namaskar'],
    ['जार्विस', 'jarvis'],
    ['बैटरी', 'baitari'],
    ['सिस्टम', 'system'],
    ['स्टेटस', 'status'],
    ['फाइलें', 'files'],
    ['फ़ाइलें', 'files'],
    ['मेमोरी', 'memory'],
    ['डेटाबेस', 'database'],
    ['हाज़िर', 'haazir'],
    ['हूँ', 'hoon'],
    ['हूं', 'hoon'],
    ['है', 'hai'],
    ['हैं', 'hain'],
    ['में', 'mein'],
    ['आपकी', 'aapki'],
    ['आपका', 'aapka'],
    ['सेवा', 'seva'],
    ['सर', 'sir'],
    ['मैं', 'main'],
    ['जी', 'jee'],
    ['नहीं', 'nahin'],
    ['कनेक्टेड', 'connected'],
    ['कनेक्ट', 'connect'],
    ['सर्वर', 'server'],
    ['टूल्स', 'tools'],
    ['पावर', 'power'],
    ['जुड़ी', 'judi'],
    ['हुई', 'hui'],
    ['प्रतिशत', 'pratishat'],
    ['।', '.'],
  ];
  let s = input;
  for (const [hi, ro] of commonMap) s = s.split(hi).join(ro);

  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];
    // Handle nukta combinations
    const combo = next === '़' ? ch + next : null;
    const cons = combo && consonants[combo] ? consonants[combo] : consonants[ch];
    if (cons) {
      if (combo) i += 1;
      const after = s[i + 1];
      if (after === '्') {
        out += cons;
        i += 1;
      } else if (after && matras[after]) {
        out += cons + matras[after];
        i += 1;
      } else if (after && after !== ' ' && after !== '\n' && (consonants[after] || after === 'ं' || after === 'ँ')) {
        out += cons + 'a';
      } else {
        out += cons;
      }
      continue;
    }
    if (vowels[ch]) { out += vowels[ch]; continue; }
    if (matras[ch]) { out += matras[ch]; continue; }
    if (ch === 'ं' || ch === 'ँ') { out += 'n'; continue; }
    if (ch === 'ः') { out += 'h'; continue; }
    if (ch === '्' || ch === '़') continue;
    out += ch;
  }
  return out;
}

function getSelectedReplyLang() {
  const sel = document.getElementById('reply-lang-select');
  return sel?.value || snapshot?.config?.voice?.replyLanguage || 'auto';
}

let ttsReqSeq = 0;

function getSelectedVoiceProfile() {
  const sel = document.getElementById('voice-profile-select');
  return sel?.value || snapshot?.config?.voice?.ttsVoice || 'auto';
}

function speakText(text) {
  if (!voiceState.ttsEnabled) return;
  try {
    const seq = ++ttsReqSeq;
    if (currentAudioEl) {
      currentAudioEl.pause();
      currentAudioEl = null;
    }
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();

    const cleaned = text.replace(/```[\s\S]*?```/g, 'code output omitted').replace(/[*_`#]/g, '').trim().slice(0, 560);
    if (!cleaned) return;
    const isHindiText = /[\u0900-\u097F]/.test(cleaned);
    const replyLang = getSelectedReplyLang();
    const voiceProfile = getSelectedVoiceProfile();
    const voices = 'speechSynthesis' in window ? (window.speechSynthesis.getVoices() || []) : [];
    const hindiVoice = voices.find((v) => v.lang.toLowerCase().startsWith('hi'));

    // Primary: ALWAYS use human-like Neural TTS (Edge Neural voices -> OpenAI gpt-4o-mini-tts fallback)
    // for English, Hindi, Marathi, and Hinglish instead of robotic Windows SAPI voices!
    if (api.synthesizeSpeech) {
      voiceState.speaking = true;
      document.getElementById('voice-status').textContent = isHindiText ? 'SPEAKING (HUMAN HI)' : 'SPEAKING (HUMAN)';
      void api.synthesizeSpeech({ text: cleaned, language: replyLang, voice: voiceProfile }).then((res) => {
        if (seq !== ttsReqSeq) return; // superseded by newer speech or cancelled
        if (res?.ok && res.audioBase64) {
          const audio = new Audio(`data:${res.mimeType || 'audio/mpeg'};base64,${res.audioBase64}`);
          currentAudioEl = audio;
          voiceState.speaking = true;
          const label = res.voice ? res.voice.split('-').pop()?.replace('Neural', '') : (isHindiText ? 'HI' : 'EN');
          document.getElementById('voice-status').textContent = `SPEAKING (${label})`;
          audio.onended = () => {
            if (seq !== ttsReqSeq) return;
            voiceState.speaking = false;
            currentAudioEl = null;
            document.getElementById('voice-status').textContent = voiceState.micActive ? 'LISTENING' : 'IDLE';
          };
          audio.onerror = () => {
            if (seq !== ttsReqSeq) return;
            voiceState.speaking = false;
            currentAudioEl = null;
            speakWithLocalSynthesis(cleaned, isHindiText, hindiVoice);
          };
          void audio.play().catch(() => {
            if (seq !== ttsReqSeq) return;
            speakWithLocalSynthesis(cleaned, isHindiText, hindiVoice);
          });
        } else {
          // Offline fallback only when neural TTS is unreachable
          speakWithLocalSynthesis(cleaned, isHindiText, hindiVoice);
        }
      }).catch(() => {
        if (seq !== ttsReqSeq) return;
        speakWithLocalSynthesis(cleaned, isHindiText, hindiVoice);
      });
      return;
    }

    speakWithLocalSynthesis(cleaned, isHindiText, hindiVoice);
  } catch {
    voiceState.speaking = false;
  }
}

function speakWithLocalSynthesis(cleaned, isHindiText, hindiVoice) {
  if (!('speechSynthesis' in window)) return;
  let spokenText = cleaned;
  const voice = isHindiText ? hindiVoice : pickVoiceForText(cleaned);

  if (isHindiText && !hindiVoice) {
    // Transliterate Devanagari to Roman phonetic text so en-IN/en-US SAPI speaks Hindi audibly
    spokenText = transliterateDevanagariToRoman(cleaned);
    showToast(
      'No Windows Hindi voice installed — using phonetic pronunciation. Click "Hindi Voice Pack" for native हिन्दी voice.',
      'warn'
    );
  }

  const utter = new SpeechSynthesisUtterance(spokenText);
  if (voice) {
    utter.voice = voice;
    utter.lang = voice.lang;
  } else {
    utter.lang = isHindiText && hindiVoice ? 'hi-IN' : 'en-IN';
  }
  utter.rate = isHindiText && !hindiVoice ? 0.92 : (snapshot?.config?.voice?.ttsRate ?? 1.0);
  utter.pitch = snapshot?.config?.voice?.ttsPitch ?? 0.95;
  utter.onstart = () => {
    voiceState.speaking = true;
    document.getElementById('voice-status').textContent = isHindiText ? 'SPEAKING (HI)' : 'SPEAKING';
  };
  utter.onend = () => {
    voiceState.speaking = false;
    document.getElementById('voice-status').textContent = voiceState.micActive ? 'LISTENING' : 'IDLE';
  };
  window.speechSynthesis.speak(utter);
}

async function stopMicrophone(silent = false, stopWake = true) {
  voiceState.micActive = false;
  voiceState.recordingMode = null;
  if (voiceState.silenceTimer) {
    clearInterval(voiceState.silenceTimer);
    voiceState.silenceTimer = null;
  }
  if (stopWake && voiceState.vadTimer) {
    clearInterval(voiceState.vadTimer);
    voiceState.vadTimer = null;
  }
  if (stopWake && voiceState.vadRecorder && voiceState.vadRecorder.state !== 'inactive') {
    try { voiceState.vadRecorder.stop(); } catch { /* ignore */ }
  }
  if (stopWake) voiceState.vadRecorder = null;
  if (voiceState.mediaRecorder && voiceState.mediaRecorder.state !== 'inactive') {
    try { voiceState.mediaRecorder.stop(); } catch { /* ignore */ }
  }
  voiceState.mediaRecorder = null;
  if (voiceState.recognition) {
    const rec = voiceState.recognition;
    voiceState.recognition = null;
    rec.onend = null;
    rec.onerror = null;
    try { rec.stop(); } catch { /* ignore */ }
  }
  if (stopWake && voiceState.vadNodes) {
    try {
      voiceState.vadNodes.processor.disconnect();
      voiceState.vadNodes.srcNode.disconnect();
      voiceState.vadNodes.silentGain.disconnect();
    } catch { /* ignore */ }
    voiceState.vadNodes = null;
  }
  if (stopWake) voiceState.vadPhase = 'wake';
  if (voiceState.micStream) {
    voiceState.micStream.getTracks().forEach((t) => t.stop());
    voiceState.micStream = null;
  }
  if (voiceState.audioCtx) {
    try { await voiceState.audioCtx.close(); } catch { /* ignore */ }
    voiceState.audioCtx = null;
    voiceState.analyser = null;
  }
  const micBtn = document.getElementById('btn-mic');
  micBtn.textContent = 'Mic Off';
  micBtn.classList.remove('is-on');
  if (!silent) {
    document.getElementById('voice-status').textContent = voiceState.wakeWordActive && !stopWake ? 'WAKE READY' : 'IDLE';
  }
}

function setWakeButtonOff() {
  voiceState.wakeWordActive = false;
  const wb = document.getElementById('btn-wakeword');
  wb.textContent = 'Wake: Off';
  wb.classList.remove('is-on');
}

function explainMicError(err) {
  const name = err?.name || '';
  const msg = String(err?.message || err || '');
  if (name === 'NotAllowedError' || /denied|permission/i.test(msg)) {
    return 'Microphone blocked. Allow mic access in Windows Settings → Privacy & security → Microphone (click "Mic Settings").';
  }
  if (name === 'NotFoundError' || /no audio|not found/i.test(msg)) {
    return 'No microphone device detected on this PC.';
  }
  if (name === 'NotReadableError') {
    return 'Microphone is busy in another app. Close other mic apps and retry.';
  }
  return `Microphone error: ${msg}`;
}

async function openMicStreamWithAnalyser() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('getUserMedia API not available.');
  }
  const selectedMicId = document.getElementById('mic-device-select')?.value || '';
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      ...(selectedMicId ? { deviceId: { exact: selectedMicId } } : {}),
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  voiceState.micStream = stream;
  const ctx = new AudioContext();
  if (ctx.state === 'suspended') {
    await ctx.resume().catch(() => {});
  }
  const src = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  src.connect(analyser);
  voiceState.audioCtx = ctx;
  voiceState.analyser = analyser;
  return stream;
}

async function startWhisperRecording(resumeWakeAfter = false) {
  const stream = await openMicStreamWithAnalyser();
  const mimeCandidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
  const chosenMime = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
  const recorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);

  voiceState.recordedChunks = [];
  voiceState.heardSpeech = false;
  voiceState.recordingMode = 'whisper';
  voiceState.micActive = true;
  voiceState.mediaRecorder = recorder;

  const lang = getSelectedVoiceLang();
  const micBtn = document.getElementById('btn-mic');
  micBtn.textContent = 'Stop & Send';
  micBtn.classList.add('is-on');
  document.getElementById('voice-status').textContent = lang === 'hi-IN' ? 'LISTENING (HI)' : 'LISTENING (EN/HI)';

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) voiceState.recordedChunks.push(ev.data);
  };

  recorder.onstop = async () => {
    const chunks = voiceState.recordedChunks;
    voiceState.recordedChunks = [];
    const blob = new Blob(chunks, { type: chosenMime || 'audio/webm' });
    if (blob.size < 400) {
      if (resumeWakeAfter && voiceState.wakeWordActive) {
        void startVadWakeWord();
      } else {
        document.getElementById('voice-status').textContent = 'IDLE';
      }
      return;
    }
    document.getElementById('voice-status').textContent = 'TRANSCRIBING…';
    try {
      const buf = await blob.arrayBuffer();
      const res = await api.transcribeAudio({
        audioBytes: buf,
        mimeType: chosenMime || 'audio/webm',
        language: lang,
      });
      if (!res.ok) {
        showToast(res.message || 'Voice transcription failed.', 'warn');
      } else if (res.text) {
        await sendUserMessage(res.text);
      } else {
        showToast('No speech detected. Please try again.', 'warn');
      }
    } catch (err) {
      showToast(`Transcription error: ${err.message || err}`, 'error');
    } finally {
      if (resumeWakeAfter && voiceState.wakeWordActive) {
        setTimeout(() => {
          if (voiceState.wakeWordActive && !voiceState.micActive) {
            void startVadWakeWord();
          }
        }, 600);
      } else {
        document.getElementById('voice-status').textContent = 'IDLE';
      }
    }
  };

  recorder.start(250);

  // Fast silence detection: auto-stop 950ms after speech finishes (max 18s clip)
  const startedAt = Date.now();
  let lastLoudAt = Date.now();
  const data = new Uint8Array(voiceState.analyser.frequencyBinCount);
  voiceState.silenceTimer = setInterval(() => {
    if (!voiceState.analyser || !voiceState.micActive) return;
    voiceState.analyser.getByteTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const dev = Math.abs(data[i] - 128);
      if (dev > peak) peak = dev;
    }
    if (peak > 12) {
      voiceState.heardSpeech = true;
      lastLoudAt = Date.now();
    }
    const elapsed = Date.now() - startedAt;
    const quietFor = Date.now() - lastLoudAt;
    if ((voiceState.heardSpeech && quietFor > 950) || elapsed > 18000) {
      void stopMicrophone(true, false);
    }
  }, 100);
}

/**
 * Single Persistent Mic Stream + 700ms Pre-Roll Ring-Buffer 16kHz WAV Engine.
 * Zero getUserMedia reopen delay between "Hey Jarvis" wake and command capture!
 * Pinning vadNodes on voiceState prevents V8 GC from silently killing onaudioprocess.
 */
async function startVadWakeWord() {
  await stopMicrophone(true, true);
  let stream;
  try {
    stream = await openMicStreamWithAnalyser();
  } catch (err) {
    showToast(explainMicError(err), 'warn');
    setWakeButtonOff();
    await stopMicrophone();
    return;
  }

  voiceState.recordingMode = 'vad_wake';
  voiceState.vadPhase = 'wake'; // 'wake' | 'command'
  voiceState.micActive = true;
  voiceState.checkingWake = false;
  voiceState.noiseFloor = 0.006;
  voiceState.commandWaitDeadline = 0;

  const micBtn = document.getElementById('btn-mic');
  micBtn.textContent = 'Speak Now';
  micBtn.classList.add('is-on');
  document.getElementById('voice-status').textContent = 'WAKE READY';

  const audioTrack = stream.getAudioTracks()[0];
  if (audioTrack) {
    audioTrack.onended = () => {
      if (voiceState.wakeWordActive && voiceState.recordingMode === 'vad_wake') {
        setTimeout(() => {
          if (voiceState.wakeWordActive) void startVadWakeWord();
        }, 1000);
      }
    };
  }

  const ctx = voiceState.audioCtx;
  if (ctx.state === 'suspended') {
    await ctx.resume().catch(() => {});
  }
  const sampleRate = ctx.sampleRate || 48000;
  const srcNode = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(2048, 1, 1);
  const silentGain = ctx.createGain();
  silentGain.gain.value = 0;
  // Pin nodes strongly on voiceState so GC can NEVER silence onaudioprocess
  voiceState.vadNodes = { srcNode, processor, silentGain };

  const preRollChunksMax = Math.max(6, Math.ceil((0.7 * sampleRate) / 2048));
  const preRoll = [];
  let activeChunks = [];
  let isCapturing = false;
  let speechFrames = 0;
  let silenceStartAt = 0;
  let clipStartAt = 0;
  let lastUiUpdate = 0;

  const enterPhase = (phase) => {
    voiceState.vadPhase = phase;
    isCapturing = false;
    speechFrames = 0;
    silenceStartAt = 0;
    activeChunks = [];
    if (phase === 'command') {
      voiceState.commandWaitDeadline = Date.now() + 9000;
      document.getElementById('voice-status').textContent = 'COMMAND — SPEAK NOW';
      document.getElementById('core-state-label').textContent = 'LISTENING · SPEAK COMMAND';
    } else {
      voiceState.commandWaitDeadline = 0;
      document.getElementById('voice-status').textContent = 'WAKE READY';
      document.getElementById('core-state-label').textContent = 'HANDS-FREE · SAY "HEY JARVIS"';
    }
  };

  const handleUtteranceWav = async (wavBuffer, durationMs, capturedPhase) => {
    if (!voiceState.wakeWordActive || voiceState.recordingMode !== 'vad_wake') return;
    if (durationMs < 280) {
      enterPhase(capturedPhase === 'command' && Date.now() < voiceState.commandWaitDeadline ? 'command' : 'wake');
      return;
    }

    voiceState.lastWakeCheckAt = Date.now();
    voiceState.checkingWake = true;
    document.getElementById('voice-status').textContent =
      capturedPhase === 'command' ? 'UNDERSTANDING…' : 'CHECKING WAKE…';

    try {
      const res = await api.transcribeAudio({
        audioBytes: wavBuffer,
        mimeType: 'audio/wav',
        language: getSelectedVoiceLang(),
      });
      if (!voiceState.wakeWordActive || voiceState.recordingMode !== 'vad_wake') return;
      if (!res?.ok) {
        showToast(res?.message || 'Voice transcription failed.', 'warn');
        enterPhase('wake');
        return;
      }

      const text = (res.text || '').trim();
      if (res.noise === true || !text || /^[\d:.,\s-]+$/.test(text)) {
        // Reject background TV / room noise / empty / hallucinated timestamps ("00:00")
        enterPhase(capturedPhase === 'command' && Date.now() < voiceState.commandWaitDeadline ? 'command' : 'wake');
        return;
      }

      // Confidence gate: NEVER execute sensitive/destructive commands from low-confidence audio
      const isSensitiveVoice = /\b(delete|remove|lock|shutdown|restart|sleep|close|clear|format)\b|हटाओ|डिलीट|लॉक|बंद|शटडाउन/i.test(text);
      if (capturedPhase === 'command' && res.confidence === 'low' && isSensitiveVoice) {
        showToast('Low audio confidence on a sensitive command — please repeat clearly.', 'warn');
        speakText(getSelectedReplyLang() === 'hi' ? 'सर, आवाज़ साफ़ नहीं आई, कृपया दोबारा बोलिए।' : 'Audio was unclear for a sensitive action. Please repeat, Sir.');
        enterPhase('command');
        return;
      }

      if (capturedPhase === 'command') {
        const cleaned = extractWakeCommand(text);
        const cmdToRun = cleaned.matched && cleaned.command.length >= 2 ? cleaned.command : text;
        enterPhase('wake');
        document.getElementById('voice-status').textContent = 'RUNNING…';
        await sendUserMessage(cmdToRun);
        if (voiceState.wakeWordActive && voiceState.recordingMode === 'vad_wake') {
          enterPhase('wake');
        }
        return;
      }

      // Phase === 'wake'
      const hit = extractWakeCommand(text);
      if (!hit.matched) {
        document.getElementById('voice-status').textContent = `HEARD: ${text.slice(0, 20)}`;
        setTimeout(() => {
          if (
            voiceState.wakeWordActive &&
            voiceState.recordingMode === 'vad_wake' &&
            voiceState.vadPhase === 'wake' &&
            !voiceState.checkingWake &&
            !isCapturing
          ) {
            document.getElementById('voice-status').textContent = 'WAKE READY';
          }
        }, 1600);
        return;
      }

      playWakeChime();
      if (hit.command.length >= 2) {
        // One-breath command ("Hey Jarvis, open Antigravity") -> instant execution!
        document.getElementById('voice-status').textContent = 'RUNNING…';
        await sendUserMessage(hit.command);
        if (voiceState.wakeWordActive && voiceState.recordingMode === 'vad_wake') {
          enterPhase('wake');
        }
      } else {
        // Wake word only -> acknowledge and switch SAME live mic stream into 'command' mode (0ms reopen!)
        const isHi = getSelectedReplyLang() === 'hi' || /[\u0900-\u097F]/.test(hit.wakeWord);
        showToast(isHi ? 'जी सर, आदेश बोलिए…' : 'Listening for your command, Sir…');
        speakText(isHi ? 'जी सर?' : 'Yes, Sir?');
        await waitUntilSpeakingFinishes(1800);
        if (voiceState.wakeWordActive && voiceState.recordingMode === 'vad_wake') {
          preRoll.length = 0;
          enterPhase('command');
        }
      }
    } catch (err) {
      showToast(`Voice error: ${err.message || err}`, 'warn');
      enterPhase('wake');
    } finally {
      voiceState.checkingWake = false;
    }
  };

  processor.onaudioprocess = (ev) => {
    if (!voiceState.wakeWordActive || voiceState.recordingMode !== 'vad_wake') return;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
      return;
    }

    // Timeout back to wake mode if user stayed silent after saying "Hey Jarvis"
    if (voiceState.vadPhase === 'command' && !isCapturing && !voiceState.checkingWake && Date.now() > voiceState.commandWaitDeadline) {
      enterPhase('wake');
    }

    if (
      voiceState.speaking ||
      voiceState.checkingWake ||
      snapshot?.emergencyStopActive ||
      snapshot?.coreState === 'executing' ||
      snapshot?.coreState === 'thinking'
    ) {
      speechFrames = 0;
      preRoll.length = 0;
      if (isCapturing) {
        isCapturing = false;
        activeChunks = [];
      }
      return;
    }

    const input = ev.inputBuffer.getChannelData(0);
    const frameCopy = new Float32Array(input.length);
    frameCopy.set(input);

    let sumSq = 0;
    for (let i = 0; i < frameCopy.length; i++) sumSq += frameCopy[i] * frameCopy[i];
    const rms = Math.sqrt(sumSq / frameCopy.length);
    const sens = snapshot?.config?.voice?.micSensitivity || 'normal';
    const baseMin = sens === 'high' ? 0.009 : sens === 'low' ? 0.025 : 0.013;
    const mult = sens === 'high' ? 1.85 : sens === 'low' ? 3.0 : 2.25;
    const threshold = Math.max(baseMin, Math.min(0.09, voiceState.noiseFloor * mult));

    // Subtle live mic bar in status readout every 250ms while waiting
    const now = Date.now();
    if (!isCapturing && now - lastUiUpdate > 300) {
      lastUiUpdate = now;
      if (voiceState.vadPhase === 'wake' && document.getElementById('voice-status').textContent.startsWith('WAKE READY')) {
        const bars = rms > threshold ? '▆' : rms > threshold * 0.5 ? '▄' : '▂';
        document.getElementById('voice-status').textContent = `WAKE READY ${bars}`;
      }
    }

    if (!isCapturing) {
      preRoll.push(frameCopy);
      if (preRoll.length > preRollChunksMax) preRoll.shift();

      if (rms > threshold) {
        speechFrames += 1;
        if (speechFrames >= 2) {
          speechFrames = 0;
          isCapturing = true;
          clipStartAt = now;
          silenceStartAt = 0;
          activeChunks = preRoll.slice();
          preRoll.length = 0;
          document.getElementById('voice-status').textContent =
            voiceState.vadPhase === 'command' ? 'HEARING COMMAND…' : 'HEARING…';
        }
      } else {
        speechFrames = 0;
        voiceState.noiseFloor = voiceState.noiseFloor * 0.96 + rms * 0.04;
      }
    } else {
      activeChunks.push(frameCopy);
      const elapsed = now - clipStartAt;
      const silenceLimit = voiceState.vadPhase === 'command' ? 850 : 550;
      const maxClipMs = voiceState.vadPhase === 'command' ? 12000 : 4800;

      if (rms < threshold * 0.78) {
        if (!silenceStartAt) silenceStartAt = now;
        if (now - silenceStartAt > silenceLimit) {
          const phaseSnapshot = voiceState.vadPhase;
          isCapturing = false;
          const chunksToEncode = activeChunks;
          activeChunks = [];
          const wav = encodeFloat32ToWav16k(chunksToEncode, sampleRate);
          void handleUtteranceWav(wav, elapsed, phaseSnapshot);
        }
      } else {
        silenceStartAt = 0;
      }
      if (elapsed > maxClipMs && isCapturing) {
        const phaseSnapshot = voiceState.vadPhase;
        isCapturing = false;
        const chunksToEncode = activeChunks;
        activeChunks = [];
        const wav = encodeFloat32ToWav16k(chunksToEncode, sampleRate);
        void handleUtteranceWav(wav, elapsed, phaseSnapshot);
      }
    }
  };

  srcNode.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(ctx.destination);

  // Store external jump trigger so clicking "Speak Now" switches phase in 0ms
  voiceState.enterCommandPhase = () => {
    preRoll.length = 0;
    enterPhase('command');
  };
}

async function startMicrophone(forWakeWord = false) {
  await stopMicrophone(true);

  // Prefer Gemini / OpenAI multimodal audio transcription whenever a key is configured!
  // Natively supports Hindi (हिन्दी), Hinglish, AND English directly inside Electron.
  if (!forWakeWord && (snapshot?.voiceTranscriptionReady || snapshot?.geminiConfigured || snapshot?.openaiConfigured) && typeof MediaRecorder !== 'undefined') {
    try {
      await startWhisperRecording();
      return;
    } catch (err) {
      showToast(explainMicError(err), 'warn');
      await stopMicrophone();
      return;
    }
  }

  // First explicitly verify mic permission so we report the TRUE reason if blocked
  try {
    await openMicStreamWithAnalyser();
  } catch (err) {
    showToast(explainMicError(err), 'warn');
    setWakeButtonOff();
    await stopMicrophone();
    return;
  }

  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    showToast(
      'Built-in SpeechRecognition is unavailable in Electron. Add OPENAI_API_KEY in Security → Secret Vault to enable Hindi & English mic recording.',
      'warn'
    );
    setWakeButtonOff();
    await stopMicrophone();
    return;
  }

  const lang = getSelectedVoiceLang();
  const rec = new SpeechRec();
  rec.lang = lang === 'hi-IN' ? 'hi-IN' : lang === 'en-US' ? 'en-US' : 'en-IN';
  rec.interimResults = false;
  rec.continuous = forWakeWord || Boolean(snapshot?.config?.voice?.continuousConversation);

  let fatalError = false;
  rec.onresult = (event) => {
    const last = event.results[event.results.length - 1];
    const transcript = last?.[0]?.transcript?.trim();
    if (!transcript) return;
    if (forWakeWord) {
      const lower = transcript.toLowerCase();
      const matched = getWakeWords().find((w) => lower.includes(w));
      if (matched) {
        const idx = lower.indexOf(matched);
        const cmd = transcript.slice(idx + matched.length).replace(/^[,.\s]+/, '').trim();
        if (cmd) void sendUserMessage(cmd);
        else {
          const isHi = /[\u0900-\u097F]/.test(matched);
          showToast(isHi ? 'जी सर, आदेश दें।' : 'Wake word detected: At your service, Sir.');
          speakText(isHi ? 'जी सर?' : 'Yes, Sir?');
        }
      }
    } else {
      void sendUserMessage(transcript);
    }
  };

  rec.onerror = (event) => {
    const code = event?.error || 'unknown';
    if (code === 'no-speech') return;
    if (code === 'aborted') {
      fatalError = true;
      return;
    }
    fatalError = true;
    setWakeButtonOff();
    if (code === 'not-allowed' || code === 'permission-denied') {
      showToast('Mic permission denied. Check Windows Settings → Privacy → Microphone (click "Mic Settings").', 'warn');
    } else if (code === 'network' || code === 'service-not-allowed') {
      showToast(
        'Electron lacks Chrome’s hosted speech service (error: ' + code + '). Add OPENAI_API_KEY in Security → Secret Vault for reliable Hindi & English voice input.',
        'warn'
      );
    } else if (code === 'audio-capture') {
      showToast('No usable microphone audio stream captured.', 'warn');
    } else {
      showToast(`Voice recognition stopped (${code}).`, 'warn');
    }
    void stopMicrophone();
  };

  rec.onend = () => {
    if (!fatalError && voiceState.wakeWordActive && forWakeWord && voiceState.recognition === rec) {
      setTimeout(() => {
        if (!fatalError && voiceState.wakeWordActive && voiceState.recognition === rec) {
          try { rec.start(); } catch { setWakeButtonOff(); void stopMicrophone(); }
        }
      }, 800);
    } else if (voiceState.micActive) {
      void stopMicrophone();
    }
  };

  voiceState.recognition = rec;
  voiceState.recordingMode = 'webspeech';
  voiceState.micActive = true;
  try {
    rec.start();
    const micBtn = document.getElementById('btn-mic');
    micBtn.textContent = forWakeWord ? 'Wake Listening' : 'Listening…';
    micBtn.classList.add('is-on');
    document.getElementById('voice-status').textContent = forWakeWord ? 'WAKE WORD' : 'LISTENING';
  } catch (err) {
    fatalError = true;
    showToast(`Could not start speech recognition: ${err.message || err}`, 'warn');
    setWakeButtonOff();
    await stopMicrophone();
  }
}

document.getElementById('btn-mic').addEventListener('click', () => {
  // Speech interruption (barge-in): immediately stop TTS when user clicks Speak Now
  ttsReqSeq++;
  if (currentAudioEl) { try { currentAudioEl.pause(); currentAudioEl = null; } catch { /* ignore */ } }
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  voiceState.speaking = false;

  if (voiceState.micActive && voiceState.recordingMode === 'vad_wake' && voiceState.enterCommandPhase) {
    playWakeChime();
    voiceState.enterCommandPhase();
  } else if (voiceState.micActive) {
    void stopMicrophone(false, false);
  } else {
    void startMicrophone(false);
  }
});
document.getElementById('mic-sens-select')?.addEventListener('change', (e) => {
  const val = e.target.value;
  if (snapshot) {
    void api.updateConfig({ voice: { ...snapshot.config.voice, micSensitivity: val } });
  }
  showToast(`Microphone sensitivity set to ${val}`);
});
document.getElementById('btn-wakeword').addEventListener('click', (e) => {
  if (!snapshot?.voiceTranscriptionReady && !window.webkitSpeechRecognition && !window.SpeechRecognition) {
    showToast('Add GEMINI_API_KEY or OPENAI_API_KEY for "Hey Jarvis" wake-word inside Electron.', 'warn');
    return;
  }
  voiceState.wakeWordActive = !voiceState.wakeWordActive;
  e.target.textContent = voiceState.wakeWordActive ? 'Wake: On' : 'Wake: Off';
  e.target.classList.toggle('is-on', voiceState.wakeWordActive);
  if (voiceState.wakeWordActive) {
    if (snapshot?.voiceTranscriptionReady && typeof MediaRecorder !== 'undefined') {
      showToast('Wake-word active! Say "Hey Jarvis", "Jarvis", or "जार्विस" anytime.');
      void startVadWakeWord();
    } else {
      void startMicrophone(true);
    }
  } else {
    void stopMicrophone(false, true);
  }
});
document.getElementById('btn-tts').addEventListener('click', (e) => {
  voiceState.ttsEnabled = !voiceState.ttsEnabled;
  e.target.textContent = voiceState.ttsEnabled ? 'TTS: On' : 'TTS: Off';
  e.target.classList.toggle('is-on', voiceState.ttsEnabled);
  if (!voiceState.ttsEnabled) {
    ttsReqSeq++;
    if (currentAudioEl) { try { currentAudioEl.pause(); currentAudioEl = null; } catch { /* ignore */ } }
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    voiceState.speaking = false;
  }
});
document.getElementById('voice-lang-select').addEventListener('change', (e) => {
  const val = e.target.value;
  voiceState.language = val;
  if (snapshot) {
    void api.updateConfig({ voice: { ...snapshot.config.voice, language: val } });
  }
  showToast(`Voice language set to ${e.target.selectedOptions[0].textContent}`);
});
document.getElementById('btn-mic-settings').addEventListener('click', () => {
  void api.openMicPrivacySettings();
});
document.getElementById('reply-lang-select').addEventListener('change', (e) => {
  const val = e.target.value;
  if (snapshot) {
    void api.updateConfig({ voice: { ...snapshot.config.voice, replyLanguage: val } });
  }
  showToast(`JARVIS reply language set to ${e.target.selectedOptions[0].textContent}`);
});
document.getElementById('btn-hindi-voice').addEventListener('click', () => {
  void api.openLanguageSettings();
  showToast('In Windows Settings → Time & language → Language & region, add Hindi with Speech pack.');
});
document.getElementById('voice-profile-select')?.addEventListener('change', (e) => {
  const val = e.target.value;
  if (snapshot) {
    void api.updateConfig({ voice: { ...snapshot.config.voice, ttsVoice: val } });
  }
  showToast(`Human voice set to ${e.target.selectedOptions[0].textContent}`);
});
document.getElementById('btn-test-voice')?.addEventListener('click', () => {
  const v = getSelectedVoiceProfile();
  const sample =
    v.startsWith('hi-')
      ? 'नमस्ते सर, मैं जार्विस हूँ। अब मेरी आवाज़ बिल्कुल इंसान जैसी है।'
      : v.startsWith('mr-')
        ? 'नमस्कार सर, मी जार्विस आहे. आता माझा आवाज नैसर्गिक मानवी आहे.'
        : getSelectedReplyLang() === 'hi' && v === 'auto'
          ? 'नमस्ते सर, मैं जार्विस हूँ। अब मेरी आवाज़ बिल्कुल इंसान जैसी है।'
          : 'At your service, Sir. My new neural human voice is online.';
  speakText(sample);
});

// ==================== CHAT & ORCHESTRATION ====================
function appendFormattedText(target, text) {
  // XSS-safe inline formatting for **bold**, *italic*, and `code`
  const tokenRegex = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      target.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const tok = match[0];
    if (tok.startsWith('**') && tok.endsWith('**')) {
      target.appendChild(el('strong', { textContent: tok.slice(2, -2) }));
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      target.appendChild(el('code', { textContent: tok.slice(1, -1) }));
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      target.appendChild(el('em', { textContent: tok.slice(1, -1) }));
    }
    lastIndex = match.index + tok.length;
  }
  if (lastIndex < text.length) {
    target.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function renderChat() {
  const container = document.getElementById('chat-messages');
  container.replaceChildren();
  for (const m of chatMessages) {
    const meta = el('div', { className: 'msg-meta' }, [
      el('span', { textContent: m.role === 'user' ? 'USER' : m.role === 'system' ? 'SYSTEM' : 'JARVIS' }),
      el('span', { className: 'mono-dim', textContent: formatTime(m.timestamp) }),
      m.mode ? el('span', { className: 'status-chip chip-muted', textContent: m.mode }) : null,
    ]);
    const body = el('div');
    appendFormattedText(body, m.content);
    const tools =
      m.toolsUsed && m.toolsUsed.length > 0
        ? el('div', { className: 'msg-tools', textContent: `MCP Executed: ${m.toolsUsed.join(' · ')}` })
        : null;
    container.appendChild(
      el('article', { className: `msg msg-${m.role}` }, [meta, body, tools])
    );
  }
  container.scrollTop = container.scrollHeight;
}

function persistChat() {
  if (api.saveConversations) {
    void api.saveConversations(chatMessages.slice(-80)).catch(() => {});
  }
}

async function sendUserMessage(raw) {
  const text = raw.trim();
  if (!text) return;
  chatMessages.push({ role: 'user', content: text, timestamp: new Date().toISOString() });
  renderChat();
  persistChat();
  try {
    const res = await api.sendMessage(text);
    chatMessages.push({
      role: 'assistant',
      content: res.reply,
      timestamp: new Date().toISOString(),
      mode: res.mode,
      serversUsed: res.serversUsed,
      toolsUsed: res.toolsUsed,
    });
    renderChat();
    persistChat();
    speakText(res.reply);
  } catch (err) {
    showToast(`Execution error: ${err.message || err}`, 'error');
  }
}

document.getElementById('btn-cancel-task').addEventListener('click', () => {
  void api.cancelTask();
  showToast('Cancellation signal dispatched.', 'warn');
});

document.getElementById('btn-pause-task')?.addEventListener('click', async () => {
  const isPaused = Boolean(snapshot?.activeTask?.paused);
  if (isPaused) {
    await api.resumeTask();
    showToast('Task resumed.');
  } else {
    await api.pauseTask();
    showToast('Task paused before next step.', 'warn');
  }
});

async function refreshMicDevices() {
  const sel = document.getElementById('mic-device-select');
  if (!sel || !navigator.mediaDevices?.enumerateDevices) return;
  try {
    const prev = sel.value;
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    sel.replaceChildren(
      el('option', { value: '', textContent: 'Mic: Default' }),
      ...devs.map((d, i) => el('option', { value: d.deviceId, textContent: d.label || `Mic ${i + 1}` }))
    );
    if (prev && devs.some((d) => d.deviceId === prev)) sel.value = prev;
  } catch {
    // ignore enumeration error
  }
}

document.getElementById('mic-device-select')?.addEventListener('change', () => {
  if (voiceState.wakeWordActive) {
    stopVoiceCapture(false);
    void startVadWakeWord();
  }
});
void refreshMicDevices();

document.getElementById('btn-reset-chat').addEventListener('click', async () => {
  await api.resetConversation();
  chatMessages.push({ role: 'system', content: 'Conversation context reset.', timestamp: new Date().toISOString() });
  renderChat();
});

// Emergency stop
async function handleEmergencyStop() {
  await api.triggerEmergencyStop('Desktop HUD Emergency Stop button');
  showToast('EMERGENCY STOP ACTIVATED — all tasks halted.', 'error');
}
document.getElementById('btn-emergency-stop').addEventListener('click', () => void handleEmergencyStop());
document.getElementById('btn-sec-stop').addEventListener('click', () => void handleEmergencyStop());
document.getElementById('btn-reset-stop').addEventListener('click', async () => {
  await api.resetEmergencyStop();
  showToast('Safety lock reset. JARVIS ready.');
});

document.getElementById('btn-resume-captcha')?.addEventListener('click', async () => {
  if (!api.resumeCaptcha) return;
  showToast('Checking Chrome for completed verification…');
  try {
    const res = await api.resumeCaptcha(15);
    chatMessages.push({
      role: 'assistant',
      content: res.reply,
      timestamp: new Date().toISOString(),
      mode: res.mode,
      serversUsed: res.serversUsed,
      toolsUsed: res.toolsUsed,
    });
    renderChat();
    speakText(res.reply);
  } catch (err) {
    showToast(`Resume error: ${err.message || err}`, 'error');
  }
});

document.getElementById('btn-dismiss-captcha')?.addEventListener('click', async () => {
  await api.dismissCaptcha?.();
  showToast('Paused Google verification task cancelled.', 'warn');
});

// ==================== RENDER SNAPSHOT ====================
function renderSnapshot(snap) {
  snapshot = snap;

  // Header indicators
  const modeInd = document.getElementById('mode-indicator');
  if (snap.mode === 'gemini') {
    modeInd.textContent = `GEMINI · ${snap.aiModel}`;
    modeInd.className = 'status-chip chip-cyan';
  } else if (snap.mode === 'openai-responses') {
    modeInd.textContent = `OPENAI · ${snap.aiModel}`;
    modeInd.className = 'status-chip chip-cyan';
  } else {
    modeInd.textContent = 'LOCAL OFFLINE';
    modeInd.className = 'status-chip chip-muted';
  }
  document.getElementById('model-badge').textContent = snap.aiModel;

  const netInd = document.getElementById('net-indicator');
  netInd.textContent = snap.networkOnline ? 'NET ONLINE' : 'NET OFFLINE';
  netInd.className = `status-chip ${snap.networkOnline ? 'chip-ok' : 'chip-warn'}`;

  const connectedServers = snap.servers.filter((s) => s.state === 'connected').length;
  document.getElementById('tab-mcp-badge').textContent = `${connectedServers}/${snap.servers.length}`;

  const secBadge = document.getElementById('tab-sec-badge');
  if (snap.pendingApprovals.length > 0) {
    secBadge.hidden = false;
    secBadge.textContent = String(snap.pendingApprovals.length);
  } else {
    secBadge.hidden = true;
  }

  document.getElementById('banner-offline').hidden = snap.mode !== 'local-offline';
  document.getElementById('banner-stop').hidden = !snap.emergencyStopActive;
  const capBanner = document.getElementById('banner-captcha');
  if (capBanner) {
    const cap = snap.pendingCaptcha;
    capBanner.hidden = !cap;
    if (cap) {
      const capText = document.getElementById('captcha-banner-text');
      if (capText) {
        capText.textContent = `HUMAN VERIFICATION REQUIRED for "${cap.query}". ${cap.reason} Complete verification in the open Chrome window, then click Resume Search (or say "resume").`;
      }
    }
  }
  const langSel = document.getElementById('voice-lang-select');
  if (langSel && document.activeElement !== langSel && snap.config?.voice?.language) {
    langSel.value = snap.config.voice.language;
  }
  const replySel = document.getElementById('reply-lang-select');
  if (replySel && document.activeElement !== replySel && snap.config?.voice?.replyLanguage) {
    replySel.value = snap.config.voice.replyLanguage;
  }
  const sensSel = document.getElementById('mic-sens-select');
  if (sensSel && document.activeElement !== sensSel && snap.config?.voice?.micSensitivity) {
    sensSel.value = snap.config.voice.micSensitivity;
  }
  const voiceProfSel = document.getElementById('voice-profile-select');
  if (voiceProfSel && document.activeElement !== voiceProfSel && snap.config?.voice?.ttsVoice) {
    voiceProfSel.value = snap.config.voice.ttsVoice;
  }

  const coreLabels = {
    idle: 'JARVIS ONLINE',
    listening: 'LISTENING...',
    understanding: 'PROCESSING REQUEST...',
    planning: 'PROCESSING REQUEST...',
    thinking: 'PROCESSING REQUEST...',
    executing: snap.activeTask?.userMessage ? `EXECUTING: ${snap.activeTask.userMessage.slice(0, 32).toUpperCase()}` : 'EXECUTING TASK...',
    verifying: 'VERIFYING OUTCOME...',
    awaiting_approval: 'VERIFICATION REQUIRED',
    error: 'SYSTEM ERROR',
    stopped: 'EMERGENCY STOP ACTIVE',
  };
  const stateLabelEl = document.getElementById('core-state-label');
  const taskSubEl = document.getElementById('core-task-sub');
  if (snap.emergencyStopActive) {
    stateLabelEl.textContent = coreLabels.stopped;
  } else if (voiceState.speaking) {
    stateLabelEl.textContent = 'JARVIS SPEAKING';
  } else if (voiceState.micActive && voiceState.recordingMode !== 'vad_wake') {
    stateLabelEl.textContent = 'LISTENING...';
  } else if (snap.pendingCaptcha) {
    stateLabelEl.textContent = 'MANUAL CAPTCHA REQUIRED';
  } else {
    stateLabelEl.textContent = coreLabels[snap.coreState] ?? 'JARVIS ONLINE';
  }
  if (taskSubEl) {
    if (snap.activeTask) {
      taskSubEl.textContent = snap.activeTask.userMessage.slice(0, 72);
    } else if (snap.pendingCaptcha) {
      taskSubEl.textContent = `Paused on "${snap.pendingCaptcha.query}" — complete check in Chrome`;
    } else if (voiceState.micActive && voiceState.recordingMode === 'vad_wake') {
      taskSubEl.textContent = 'Hands-free armed · Say "Jarvis" or type below';
    } else {
      taskSubEl.textContent = `${connectedServers}/${snap.servers.length} MCP Servers · ${snap.servers.reduce((acc, s) => acc + (s.permittedToolCount || 0), 0)} Active Tools`;
    }
  }

  // Left panel status + network readout
  const telChip = document.getElementById('tel-status-chip');
  if (telChip) {
    telChip.textContent = snap.emergencyStopActive ? 'STOPPED' : connectedServers > 0 ? 'NOMINAL' : 'OFFLINE';
    telChip.className = `status-chip ${snap.emergencyStopActive ? 'chip-danger' : connectedServers > 0 ? 'chip-ok' : 'chip-warn'}`;
  }
  const telNet = document.getElementById('tel-net-val');
  if (telNet) {
    telNet.textContent = snap.networkOnline ? 'ONLINE' : 'OFFLINE';
    telNet.className = `mono ${snap.networkOnline ? 'ok-text' : 'danger-text'}`;
  }

  // Right panel live Browser & Active Tools status
  const brBox = document.getElementById('hud-browser-status');
  if (brBox) {
    const brSrv = snap.servers.find((s) => s.id === 'browser');
    const totalTools = snap.servers.reduce((acc, s) => acc + (s.permittedToolCount || 0), 0);
    const lastBr = snap.toolHistory.find((h) => h.serverId === 'browser');
    brBox.replaceChildren(
      el('div', { className: 'exec-item-top' }, [
        el('span', { textContent: 'Playwright Browser' }),
        el('span', {
          className: snap.pendingCaptcha ? 'warn-text' : brSrv?.state === 'connected' ? 'ok-text' : 'danger-text',
          textContent: snap.pendingCaptcha ? 'CAPTCHA PAUSED' : brSrv?.state === 'connected' ? `READY (${brSrv.permittedToolCount}t)` : (brSrv?.state ?? 'offline'),
        }),
      ]),
      el('div', {
        className: 'mono-dim',
        textContent: lastBr
          ? `Last: ${lastBr.toolName} · ${lastBr.durationMs}ms${lastBr.verified === false ? ' (unverified)' : ''}`
          : `Active permitted MCP tools: ${totalTools}`,
      })
    );
  }
  const idleTaskEl = document.getElementById('hud-idle-task');
  if (idleTaskEl) idleTaskEl.hidden = Boolean(snap.activeTask);

  // Zero-click auto-arm hands-free wake-word listener on startup!
  if (
    !wakeAutoStartAttempted &&
    snap.config?.voice?.autoStartWakeWord !== false &&
    snap.voiceTranscriptionReady &&
    !snap.emergencyStopActive &&
    typeof MediaRecorder !== 'undefined'
  ) {
    wakeAutoStartAttempted = true;
    setWakeButtonState(true);
    setTimeout(() => {
      if (voiceState.wakeWordActive && !voiceState.micActive) {
        showToast('Hands-free ready! Just say "Jarvis" or "Hey Jarvis" — no clicks needed.');
        void startVadWakeWord();
      }
    }, 600);
  }

  // Telemetry
  if (snap.telemetry) {
    const t = snap.telemetry;
    document.getElementById('tel-cpu-val').textContent = `${t.cpuLoadPercent}%`;
    document.getElementById('tel-cpu-bar').style.inlineSize = `${Math.min(100, t.cpuLoadPercent)}%`;
    document.getElementById('tel-mem-val').textContent = `${t.memUsedGb} / ${t.memTotalGb} GB`;
    document.getElementById('tel-mem-bar').style.inlineSize = `${Math.min(100, t.memUsedPercent)}%`;
    if (t.hasBattery && t.batteryPercent != null) {
      document.getElementById('tel-bat-val').textContent = `${t.batteryPercent}%${t.batteryCharging ? ' ⚡' : ''}`;
      document.getElementById('tel-bat-bar').style.inlineSize = `${Math.min(100, t.batteryPercent)}%`;
    } else {
      document.getElementById('tel-bat-val').textContent = 'AC / N/A';
      document.getElementById('tel-bat-bar').style.inlineSize = '100%';
    }
    document.getElementById('tel-meta').textContent = `${t.hostname} · ${t.osPlatform} · Uptime ${t.uptimeHours}h`;
  }

  // Active task bar (V6.0 live plan, active app, interpretation, pause/resume & real verification)
  const taskBar = document.getElementById('active-task-bar');
  if (snap.activeTask) {
    taskBar.hidden = false;
    const at = snap.activeTask;
    document.getElementById('active-task-title').textContent = `[${(at.plan?.complexity ?? 'simple').toUpperCase()} · ${at.status.toUpperCase()}] ${at.userMessage.slice(0, 64)}`;
    const pauseBtn = document.getElementById('btn-pause-task');
    if (pauseBtn) pauseBtn.textContent = at.paused ? 'Resume' : 'Pause';
    const metaEl = document.getElementById('active-task-meta');
    if (metaEl) {
      const parts = [];
      if (at.interpretation) parts.push(`Resolved: ${at.interpretation}`);
      if (at.activeApp) parts.push(`App: ${at.activeApp}`);
      if (at.plan?.plannedSteps?.length) parts.push(`Plan: ${at.plan.plannedSteps.join(' → ')}`);
      if (at.verificationSummary) parts.push(`Verify: ${at.verificationSummary}`);
      metaEl.textContent = parts.join(' | ');
    }
    const stepsBox = document.getElementById('active-task-steps');
    stepsBox.replaceChildren(
      ...at.steps.map((st) =>
        el('span', { className: `step-pill ${st.status}`, textContent: `${st.index}. ${st.label}` })
      )
    );
  } else {
    taskBar.hidden = true;
  }

  // HUD MCP mini strip
  const strip = document.getElementById('hud-mcp-strip');
  strip.replaceChildren(
    ...snap.servers.map((s) =>
      el('div', { className: 'mcp-mini-item' }, [
        el('span', {}, [el('span', { className: `dot dot-${s.state}` }), s.id]),
        el('span', {
          className: 'mono-dim',
          textContent: s.state === 'connected' ? `${s.permittedToolCount}t · ${s.latencyMs ?? 0}ms` : s.state,
        }),
      ])
    )
  );

  // Tool history
  const histBox = document.getElementById('hud-tool-history');
  if (snap.toolHistory.length === 0) {
    histBox.replaceChildren(el('div', { className: 'muted small', textContent: 'No tool calls executed yet.' }));
  } else {
    histBox.replaceChildren(
      ...snap.toolHistory.slice(0, 20).map((h) =>
        el('div', { className: 'exec-item' }, [
          el('div', { className: 'exec-item-top' }, [
            el('span', { textContent: `${h.serverId}.${h.toolName}` }),
            el('span', { className: h.success ? 'ok-text' : 'danger-text', textContent: h.success ? `${h.durationMs}ms` : 'ERR' }),
          ]),
          el('div', { className: 'mono-dim', textContent: `${formatTime(h.timestamp)} · risk=${h.riskLevel}` }),
        ])
      )
    );
  }

  // Insights rail
  const insBox = document.getElementById('hud-insights');
  const topRecs = snap.recommendations.slice(0, 4);
  if (topRecs.length === 0) {
    insBox.replaceChildren(el('div', { className: 'muted small', textContent: 'All monitored systems nominal.' }));
  } else {
    insBox.replaceChildren(
      ...topRecs.map((r) =>
        el('div', { className: 'insight-item' }, [
          el('div', { className: r.priority === 'high' ? 'warn-text' : '', textContent: r.title }),
          el('div', { className: 'mono-dim', textContent: r.suggestedAction }),
        ])
      )
    );
  }

  renderMcpDashboard(snap);
  renderLearningView(snap);
  renderSecurityView(snap);
}

function renderMcpDashboard(snap) {
  const connected = snap.servers.filter((s) => s.state === 'connected').length;
  const authReq = snap.servers.filter((s) => s.state === 'auth_required').length;
  const errors = snap.servers.filter((s) => s.state === 'error' || s.state === 'trust_blocked').length;
  const totalTools = snap.servers.reduce((sum, s) => sum + s.permittedToolCount, 0);

  document.getElementById('mcp-summary-cards').replaceChildren(
    summaryCard(String(connected), 'CONNECTED'),
    summaryCard(String(snap.servers.length - connected), 'OFFLINE / DISABLED'),
    summaryCard(String(authReq), 'AUTH REQUIRED'),
    summaryCard(String(errors), 'ERRORS / BLOCKED'),
    summaryCard(String(totalTools), 'PERMITTED TOOLS')
  );

  const grid = document.getElementById('mcp-server-grid');
  grid.replaceChildren(
    ...snap.servers.map((s) => {
      const actions = [];
      if (s.trustStatus !== 'trusted') {
        const trustBtn = el('button', { type: 'button', className: 'btn-warn', textContent: 'Review & Trust' });
        trustBtn.addEventListener('click', () => void openPermissionsModal(s));
        actions.push(trustBtn);
      } else if (!s.enabled) {
        const enBtn = el('button', { type: 'button', className: 'btn-primary btn-sm', textContent: 'Enable' });
        enBtn.addEventListener('click', () => void runMcpAction(() => api.mcpEnable(s.id), `Enabled ${s.id}`));
        actions.push(enBtn);
      } else {
        const disBtn = el('button', { type: 'button', className: 'btn-mini', textContent: 'Disable' });
        disBtn.addEventListener('click', () => void runMcpAction(() => api.mcpDisable(s.id), `Disabled ${s.id}`));
        actions.push(disBtn);
      }

      if (s.enabled && s.trustStatus === 'trusted') {
        const recBtn = el('button', { type: 'button', className: 'btn-mini', textContent: 'Reconnect' });
        recBtn.addEventListener('click', () => void runMcpAction(() => api.mcpReconnect(s.id), `Reconnected ${s.id}`));
        actions.push(recBtn);
      }
      if (s.state === 'connected') {
        const discBtn = el('button', { type: 'button', className: 'btn-mini', textContent: 'Disconnect' });
        discBtn.addEventListener('click', () => void runMcpAction(() => api.mcpDisconnect(s.id), `Disconnected ${s.id}`));
        actions.push(discBtn);
      }

      const inspBtn = el('button', { type: 'button', className: 'btn-mini', textContent: `Tools (${s.toolCount})` });
      inspBtn.addEventListener('click', () => openInspectModal(s));
      actions.push(inspBtn);

      const permBtn = el('button', { type: 'button', className: 'btn-mini', textContent: 'Permissions' });
      permBtn.addEventListener('click', () => void openPermissionsModal(s));
      actions.push(permBtn);

      if (!s.builtIn) {
        const rmBtn = el('button', { type: 'button', className: 'btn-mini btn-danger', textContent: 'Remove' });
        rmBtn.addEventListener('click', () => void runMcpAction(() => api.mcpRemoveServer(s.id), `Removed ${s.id}`));
        actions.push(rmBtn);
      }

      return el('article', { className: 'mcp-card' }, [
        el('div', { className: 'mcp-card-head' }, [
          el('div', {}, [
            el('div', { className: 'mcp-card-title', textContent: s.name }),
            el('div', { className: 'mono-dim', textContent: `${s.id} · ${s.transport}` }),
          ]),
          el('span', { className: stateChipClass(s.state), textContent: s.state.toUpperCase() }),
        ]),
        el('p', { className: 'muted small', textContent: s.description }),
        el('div', { className: 'mcp-card-meta' }, [
          el('span', { textContent: `trust=${s.trustStatus}` }),
          el('span', { textContent: `scope=${s.permissionLevel}` }),
          el('span', { textContent: `auth=${s.authStatus}` }),
          el('span', { textContent: `tools=${s.permittedToolCount}/${s.toolCount}` }),
          el('span', { textContent: `last=${formatTime(s.lastConnectedAt)}` }),
          s.reconnectAttempts > 0
            ? el('span', { textContent: `retries=${s.reconnectAttempts}/${s.maxReconnectAttempts}` })
            : null,
          s.lastError ? el('div', { className: 'mcp-card-error', textContent: s.lastError }) : null,
        ]),
        el('div', { className: 'mcp-card-actions' }, actions),
      ]);
    })
  );

  // Connection logs
  const logBox = document.getElementById('mcp-logs');
  logBox.replaceChildren(
    ...snap.connectionLogs.slice().reverse().slice(0, 60).map((l) =>
      el('div', {
        className: l.level === 'error' ? 'log-line-error' : l.level === 'warn' ? 'log-line-warn' : 'log-line-info',
        textContent: `[${formatTime(l.timestamp)}] [${l.scope}] ${l.message}`,
      })
    )
  );
}

function summaryCard(value, label) {
  return el('div', { className: 'summary-card' }, [
    el('div', { className: 'summary-value', textContent: value }),
    el('div', { className: 'summary-label', textContent: label }),
  ]);
}

function renderLearningView(snap) {
  const total = snap.experiences.length;
  const ok = snap.experiences.filter((e) => e.success).length;
  const corrections = snap.experiences.filter((e) => e.userFeedback?.rating === 'correction').length;
  const rate = total > 0 ? Math.round((ok / total) * 100) : 100;

  document.getElementById('learning-metrics').replaceChildren(
    summaryCard(String(total), 'EXPERIENCES'),
    summaryCard(`${rate}%`, 'SUCCESS RATE'),
    summaryCard(String(corrections), 'CORRECTIONS'),
    summaryCard(String(snap.proposals.length), 'PROPOSALS')
  );

  const recsBox = document.getElementById('learning-recs');
  recsBox.replaceChildren(
    ...snap.recommendations.map((r) =>
      el('div', { className: 'stack-card' }, [
        el('div', { className: 'exec-item-top' }, [
          el('strong', { textContent: r.title }),
          el('span', { className: `status-chip ${r.priority === 'high' ? 'chip-warn' : 'chip-muted'}`, textContent: r.priority.toUpperCase() }),
        ]),
        el('p', { className: 'muted small', textContent: r.rationale }),
        el('div', { className: 'mono-dim', textContent: `Action: ${r.suggestedAction}` }),
      ])
    )
  );

  const expBox = document.getElementById('learning-experiences');
  if (snap.experiences.length === 0) {
    expBox.replaceChildren(el('div', { className: 'muted small', textContent: 'No task experiences recorded yet.' }));
  } else {
    expBox.replaceChildren(
      ...snap.experiences.slice(0, 15).map((e) => {
        const fbBtn = el('button', { type: 'button', className: 'btn-mini', textContent: e.userFeedback ? 'Update Feedback' : 'Give Feedback' });
        fbBtn.addEventListener('click', () => {
          const form = document.getElementById('form-feedback');
          form.elements.experienceId.value = e.id;
          document.getElementById('dlg-feedback').showModal();
        });
        return el('div', { className: 'stack-card' }, [
          el('div', { className: 'exec-item-top' }, [
            el('span', { textContent: `${e.taskType} · ${e.userPromptSummary.slice(0, 48)}` }),
            el('span', { className: e.success ? 'ok-text' : 'danger-text', textContent: `${e.durationMs}ms` }),
          ]),
          el('div', { className: 'mono-dim', textContent: `Tools: ${e.toolsUsed.join(', ') || 'none'}` }),
          e.userFeedback
            ? el('div', { className: 'small warn-text', textContent: `Feedback (${e.userFeedback.rating}${e.userFeedback.issueType ? ` / ${e.userFeedback.issueType}` : ''}): ${e.userFeedback.comment}` })
            : null,
          el('div', { className: 'mcp-card-actions' }, [fbBtn]),
        ]);
      })
    );
  }

  // Prompt versions
  const pvBox = document.getElementById('prompt-versions-list');
  pvBox.replaceChildren(
    ...snap.promptVersions.versions.map((v) => {
      const isActive = v.version === snap.promptVersions.activeVersion;
      const btn = isActive
        ? el('span', { className: 'status-chip chip-ok', textContent: 'ACTIVE' })
        : el('button', { type: 'button', className: 'btn-mini', textContent: 'Activate / Rollback' });
      if (!isActive) {
        btn.addEventListener('click', () => void runMcpAction(() => api.activatePromptVersion(v.version), `Activated prompt ${v.version}`));
      }
      return el('div', { className: 'stack-card' }, [
        el('div', { className: 'exec-item-top' }, [
          el('strong', { textContent: `${v.version} — ${v.note}` }),
          btn,
        ]),
        el('div', { className: 'mono-dim', textContent: `${v.file} · sha256:${(v.sha256 || '').slice(0, 12)}` }),
      ]);
    })
  );

  // Improvement proposals
  const propBox = document.getElementById('proposals-list');
  if (snap.proposals.length === 0) {
    propBox.replaceChildren(el('div', { className: 'muted small', textContent: 'No pending improvement proposals.' }));
  } else {
    propBox.replaceChildren(
      ...snap.proposals.map((p) => {
        const btns = [];
        if (p.status === 'draft' || p.status === 'sandbox_tested') {
          const testBtn = el('button', { type: 'button', className: 'btn-mini', textContent: 'Run Sandbox Test' });
          testBtn.addEventListener('click', () => void runMcpAction(() => api.runSandboxTest(p.id), `Sandbox test finished for ${p.id}`));
          btns.push(testBtn);
        }
        if (p.status === 'sandbox_tested' && p.sandboxTestResult?.passed) {
          const appBtn = el('button', { type: 'button', className: 'btn-primary btn-sm', textContent: 'Approve & Apply' });
          appBtn.addEventListener('click', () => void runMcpAction(() => api.approveProposal(p.id), `Applied proposal ${p.id}`));
          btns.push(appBtn);
        }
        if (p.status !== 'approved' && p.status !== 'rejected') {
          const rejBtn = el('button', { type: 'button', className: 'btn-mini btn-danger', textContent: 'Reject' });
          rejBtn.addEventListener('click', () => void runMcpAction(() => api.rejectProposal(p.id), `Rejected ${p.id}`));
          btns.push(rejBtn);
        }
        return el('div', { className: 'stack-card' }, [
          el('div', { className: 'exec-item-top' }, [
            el('strong', { textContent: p.title }),
            el('span', { className: 'status-chip chip-cyan', textContent: p.status.toUpperCase() }),
          ]),
          el('div', { className: 'muted small', textContent: p.description }),
          p.sandboxTestResult
            ? el('pre', { className: 'schema-pre', textContent: p.sandboxTestResult.output })
            : null,
          el('div', { className: 'mcp-card-actions' }, btns),
        ]);
      })
    );
  }
}

function renderSecurityView(snap) {
  // Pending approvals
  const aprBox = document.getElementById('sec-approvals');
  if (snap.pendingApprovals.length === 0) {
    aprBox.replaceChildren(el('div', { className: 'muted small', textContent: 'No pending approval requests.' }));
  } else {
    aprBox.replaceChildren(
      ...snap.pendingApprovals.map((a) => {
        const deny = el('button', { type: 'button', className: 'btn-mini', textContent: 'Deny' });
        deny.addEventListener('click', () => void api.resolveApproval(a.id, false));
        const ok = el('button', { type: 'button', className: 'btn-danger btn-sm', textContent: 'Approve' });
        ok.addEventListener('click', () => void api.resolveApproval(a.id, true));
        return el('div', { className: 'stack-card' }, [
          el('div', { className: 'exec-item-top' }, [
            el('strong', { textContent: `${a.serverId}.${a.toolName}` }),
            el('span', { className: riskChipClass(a.riskLevel), textContent: a.riskLevel.toUpperCase() }),
          ]),
          el('div', { className: 'small', textContent: a.reason }),
          el('pre', { className: 'schema-pre', textContent: JSON.stringify(a.argsPreview, null, 2) }),
          el('div', { className: 'mcp-card-actions' }, [deny, ok]),
        ]);
      })
    );
  }

  // Policy controls (only sync if user isn't currently focused inside policy select)
  const provSel = document.getElementById('cfg-provider');
  if (provSel && document.activeElement !== provSel) provSel.value = snap.config.ai.provider || 'auto';

  const gemSel = document.getElementById('cfg-gemini-model');
  if (gemSel && gemSel.options.length === 0) {
    const gemModels = snap.config.ai.geminiAvailableModels || [
      'gemini-3.5-flash-lite',
      'gemini-3.5-flash',
      'gemini-3.6-flash',
      'gemini-3.7-flash',
      'gemini-3.8-flash',
    ];
    for (const m of gemModels) {
      gemSel.appendChild(el('option', { value: m, textContent: m }));
    }
  }
  if (gemSel && document.activeElement !== gemSel) {
    gemSel.value = snap.config.ai.geminiModel || 'gemini-3.5-flash-lite';
  }

  const modelSel = document.getElementById('cfg-model');
  if (modelSel.options.length === 0) {
    for (const m of snap.config.ai.availableModels) {
      modelSel.appendChild(el('option', { value: m, textContent: m }));
    }
  }
  if (document.activeElement !== modelSel) modelSel.value = snap.config.ai.model;
  document.getElementById('cfg-req-high').checked = Boolean(snap.config.security.requireApprovalForHigh);
  document.getElementById('cfg-req-mod').checked = Boolean(snap.config.security.requireApprovalForModerate);
  document.getElementById('cfg-untrusted').checked = Boolean(snap.config.security.treatToolDescriptionsAsUntrusted);
  document.getElementById('cfg-remote-mcp').checked = Boolean(snap.config.ai.enableResponsesRemoteMcpPassThrough);
  const autoStartEl = document.getElementById('cfg-autostart');
  if (autoStartEl && api.getAutoStart) {
    void api.getAutoStart().then((r) => {
      if (r && typeof r.openAtLogin === 'boolean') autoStartEl.checked = r.openAtLogin;
    }).catch(() => {});
  }
  const updatesRepoEl = document.getElementById('cfg-updates-repo');
  if (updatesRepoEl && document.activeElement !== updatesRepoEl) {
    updatesRepoEl.value = snap.config.updates?.githubRepo ?? '';
  }
  const updatesStatusEl = document.getElementById('updates-status-text');
  if (updatesStatusEl && !updatesStatusEl.dataset.checked) {
    updatesStatusEl.textContent = `Installed version: v${snap.version}`;
  }

  // Secrets list
  const secBox = document.getElementById('sec-secrets');
  secBox.replaceChildren(
    ...snap.secrets.map((sec) => {
      const btns = [];
      const setBtn = el('button', { type: 'button', className: 'btn-mini', textContent: sec.configured ? 'Replace' : 'Configure' });
      setBtn.addEventListener('click', () => {
        document.getElementById('form-secret').elements.name.value = sec.name;
        document.getElementById('dlg-secret').showModal();
      });
      btns.push(setBtn);
      if (sec.configured && api.validateSecret) {
        const valBtn = el('button', { type: 'button', className: 'btn-mini', textContent: 'Validate' });
        valBtn.addEventListener('click', async () => {
          valBtn.disabled = true;
          valBtn.textContent = 'Checking…';
          try {
            const res = await api.validateSecret(sec.name);
            showToast(res.detail, res.ok ? 'info' : 'error');
          } catch (err) {
            showToast(`Validation error: ${err.message || err}`, 'error');
          } finally {
            valBtn.disabled = false;
            valBtn.textContent = 'Validate';
          }
        });
        btns.push(valBtn);
      }
      if (sec.configured && sec.source !== 'env') {
        const delBtn = el('button', { type: 'button', className: 'btn-mini btn-danger', textContent: 'Delete' });
        delBtn.addEventListener('click', () => void runMcpAction(() => api.deleteSecret(sec.name), `Removed secret ${sec.name}`));
        btns.push(delBtn);
      }
      return el('div', { className: 'mcp-mini-item' }, [
        el('div', {}, [
          el('strong', { className: 'mono', textContent: sec.name }),
          el('span', { className: 'mono-dim', textContent: ` · ${sec.source}` }),
        ]),
        el('div', { className: 'panel-actions' }, [
          el('span', { className: `status-chip ${sec.configured ? 'chip-ok' : 'chip-muted'}`, textContent: sec.configured ? 'SET' : 'EMPTY' }),
          ...btns,
        ]),
      ]);
    })
  );

  // Audit integrity chip
  const badge = document.getElementById('audit-integrity-badge');
  badge.textContent = snap.auditIntegrity.valid
    ? `CHAIN VALID (${snap.auditIntegrity.totalEntries})`
    : 'CHAIN INVALID';
  badge.className = `status-chip ${snap.auditIntegrity.valid ? 'chip-ok' : 'chip-danger'}`;
}

async function refreshAuditLog() {
  const res = await api.getAuditLog(100);
  const box = document.getElementById('sec-audit-log');
  box.replaceChildren(
    ...res.entries.map((entry) =>
      el('div', {
        className: entry.severity === 'critical' || entry.severity === 'error' ? 'log-line-error' : entry.severity === 'warning' ? 'log-line-warn' : 'log-line-info',
        textContent: `#${entry.seq} [${formatTime(entry.timestamp)}] ${entry.event} (${entry.serverId ?? entry.actor}) ${entry.toolName ? `tool=${entry.toolName}` : ''}`,
      })
    )
  );
}

async function runMcpAction(fn, okMsg) {
  try {
    await fn();
    showToast(okMsg);
    const next = await api.getSnapshot();
    renderSnapshot(next);
  } catch (err) {
    showToast(err.message || String(err), 'error');
  }
}

// ==================== MODALS & FORMS ====================
function openInspectModal(server) {
  document.getElementById('dlg-inspect-title').textContent = `Inspect: ${server.name}`;
  const body = document.getElementById('dlg-inspect-body');
  const nodes = [];

  if (server.tools.length === 0) {
    nodes.push(el('p', { className: 'muted', textContent: 'No tools discovered (server is disconnected or exposes no tools).' }));
  } else {
    nodes.push(el('h3', { textContent: `Tools (${server.tools.length})` }));
    for (const t of server.tools) {
      nodes.push(
        el('div', { className: 'stack-card' }, [
          el('div', { className: 'exec-item-top' }, [
            el('strong', { className: 'mono', textContent: t.name }),
            el('div', { className: 'panel-actions' }, [
              el('span', { className: riskChipClass(t.riskLevel), textContent: t.riskLevel.toUpperCase() }),
              el('span', { className: `status-chip ${t.permitted ? 'chip-ok' : 'chip-danger'}`, textContent: t.permitted ? 'PERMITTED' : 'BLOCKED' }),
            ]),
          ]),
          el('div', { className: 'small muted', textContent: t.sanitizedDescription }),
          t.injectionFlags?.length
            ? el('div', { className: 'small warn-text', textContent: `Security flags: ${t.injectionFlags.join(', ')}` })
            : null,
          el('pre', { className: 'schema-pre', textContent: JSON.stringify(t.inputSchema, null, 2) }),
        ])
      );
    }
  }

  if (server.resources?.length) {
    nodes.push(el('h3', { textContent: `Resources (${server.resources.length})` }));
    for (const r of server.resources) {
      nodes.push(el('div', { className: 'stack-card', textContent: `${r.name} — ${r.uri}` }));
    }
  }
  if (server.prompts?.length) {
    nodes.push(el('h3', { textContent: `Prompts (${server.prompts.length})` }));
    for (const p of server.prompts) {
      nodes.push(el('div', { className: 'stack-card', textContent: `${p.name} — ${p.description ?? ''}` }));
    }
  }

  body.replaceChildren(...nodes);
  document.getElementById('dlg-inspect-server').showModal();
}

async function openPermissionsModal(server) {
  const form = document.getElementById('form-permissions');
  form.elements.serverId.value = server.id;
  form.elements.permissionLevel.value = server.permissionLevel;
  form.elements.maxAllowedRisk.value = server.maxAllowedRisk;
  form.elements.allowedTools.value = '*';
  form.elements.deniedTools.value = '';

  const trustBox = document.getElementById('dlg-perm-trust');
  trustBox.replaceChildren(el('div', { className: 'muted', textContent: 'Running trust checks…' }));
  const approveBtn = document.getElementById('btn-approve-trust');
  approveBtn.hidden = server.trustStatus === 'trusted';

  document.getElementById('dlg-permissions').showModal();
  const check = await api.mcpInspectTrust(server.id);
  trustBox.replaceChildren(
    el('strong', { textContent: `Trust Score: ${check.score}/100 — ${check.summary}` }),
    ...check.checks.map((c) =>
      el('div', {
        className: c.passed ? 'ok-text small' : c.severity === 'error' ? 'danger-text small' : 'warn-text small',
        textContent: `${c.passed ? '✓' : '✗'} ${c.name}: ${c.detail}`,
      })
    )
  );
  approveBtn.onclick = async () => {
    await runMcpAction(() => api.mcpApproveTrust(server.id, true), `Approved trust & enabled ${server.id}`);
    document.getElementById('dlg-permissions').close();
  };
}

document.getElementById('form-permissions').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const splitList = (raw) =>
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  await runMcpAction(
    () =>
      api.mcpUpdatePermissions({
        serverId: f.elements.serverId.value,
        permissionLevel: f.elements.permissionLevel.value,
        maxAllowedRisk: f.elements.maxAllowedRisk.value,
        allowedTools: splitList(f.elements.allowedTools.value || '*'),
        deniedTools: splitList(f.elements.deniedTools.value || ''),
      }),
    'Updated MCP server permissions'
  );
  document.getElementById('dlg-permissions').close();
});

// Add server modal
document.getElementById('btn-open-add-server').addEventListener('click', () => {
  document.getElementById('dlg-add-server').showModal();
});
document.getElementById('add-srv-transport').addEventListener('change', (e) => {
  const isStdio = e.target.value === 'stdio';
  document.getElementById('add-srv-url-wrap').hidden = isStdio;
  document.getElementById('add-srv-stdio-wrap').hidden = !isStdio;
});
document.getElementById('form-add-server').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const transport = f.elements.transport.value;
  const authType = f.elements.authType.value;
  const input = {
    id: f.elements.id.value,
    name: f.elements.name.value,
    description: f.elements.description.value,
    transport,
    permissionLevel: f.elements.permissionLevel.value,
    maxAllowedRisk: f.elements.permissionLevel.value === 'read_only' ? 'low' : f.elements.permissionLevel.value === 'restricted' ? 'moderate' : 'high',
    url: transport === 'streamable_http' ? f.elements.url.value : undefined,
    command: transport === 'stdio' ? f.elements.command.value : undefined,
    args: transport === 'stdio' ? f.elements.args.value.split(/\s+/).filter(Boolean) : undefined,
    auth: {
      type: authType,
      secretName: authType !== 'none' ? f.elements.secretName.value : undefined,
      required: authType !== 'none',
    },
  };
  await runMcpAction(() => api.mcpAddServer(input), `Registered "${input.id}" (pending trust review)`);
  f.reset();
  document.getElementById('dlg-add-server').close();
});

// Secret modal
document.getElementById('btn-open-secret-modal').addEventListener('click', () => {
  document.getElementById('dlg-secret').showModal();
});
document.getElementById('form-secret').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const name = f.elements.name.value;
  const value = f.elements.value.value;
  f.elements.value.value = '';
  await runMcpAction(() => api.setSecret(name, value), `Stored secret "${name}" securely`);
  document.getElementById('dlg-secret').close();
});

// Policy save
document.getElementById('btn-save-policy').addEventListener('click', () => {
  const autoStartChecked = Boolean(document.getElementById('cfg-autostart')?.checked);
  if (api.setAutoStart) {
    void api.setAutoStart(autoStartChecked).catch(() => {});
  }
  void runMcpAction(
    () =>
      api.updateConfig({
        ai: {
          ...snapshot.config.ai,
          provider: document.getElementById('cfg-provider').value,
          geminiModel: document.getElementById('cfg-gemini-model').value,
          model: document.getElementById('cfg-model').value,
          enableResponsesRemoteMcpPassThrough: document.getElementById('cfg-remote-mcp').checked,
        },
        security: {
          ...snapshot.config.security,
          requireApprovalForHigh: document.getElementById('cfg-req-high').checked,
          requireApprovalForModerate: document.getElementById('cfg-req-mod').checked,
          treatToolDescriptionsAsUntrusted: document.getElementById('cfg-untrusted').checked,
        },
        updates: {
          enabled: true,
          githubRepo: (document.getElementById('cfg-updates-repo')?.value ?? '').trim(),
          checkOnStartup: Boolean(snapshot.config.updates?.checkOnStartup),
        },
      }),
    'Security & AI policy saved'
  );
});

let pendingUpdateUrl = null;
document.getElementById('btn-setup-byok')?.addEventListener('click', () => {
  switchTab('security');
  document.getElementById('form-secret').elements.name.value = 'GEMINI_API_KEY';
  document.getElementById('dlg-secret').showModal();
});
document.getElementById('btn-check-updates')?.addEventListener('click', async () => {
  if (!api.checkForUpdates) return;
  const statusEl = document.getElementById('updates-status-text');
  if (statusEl) statusEl.textContent = 'Checking GitHub Releases…';
  try {
    const res = await api.checkForUpdates();
    if (statusEl) {
      statusEl.dataset.checked = '1';
      statusEl.textContent = res.message;
    }
    showToast(res.message, res.updateAvailable ? 'warn' : 'info');
    if (res.updateAvailable && (res.downloadUrl || res.releaseUrl)) {
      pendingUpdateUrl = res.downloadUrl || res.releaseUrl;
      document.getElementById('dlg-update-body').replaceChildren(
        el('strong', { textContent: `${res.releaseName || `v${res.latestVersion}`} (current: v${res.currentVersion})` }),
        res.sha256 ? el('div', { className: 'mono-dim', textContent: `Integrity digest: ${res.sha256}` }) : el('div', { className: 'mono-dim', textContent: 'Verify SHA-256 checksum on the GitHub Release page before installing.' }),
        el('pre', { className: 'schema-pre', textContent: res.releaseNotes || 'No release notes provided.' }),
        el('div', { className: 'muted small', textContent: 'Your settings, memories, API keys, and conversations in %APPDATA%\\JARVIS AI are preserved across upgrades.' })
      );
      document.getElementById('dlg-update').showModal();
    }
  } catch (err) {
    showToast(`Update check error: ${err.message || err}`, 'error');
  }
});
document.getElementById('btn-approve-update')?.addEventListener('click', async () => {
  const url = pendingUpdateUrl;
  pendingUpdateUrl = null;
  document.getElementById('dlg-update').close();
  if (url && api.openReleaseUrl) {
    await api.openReleaseUrl(url);
  }
});

// Learning & Self-Improvement modals
document.getElementById('btn-refresh-recs').addEventListener('click', () => {
  void runMcpAction(() => api.refreshRecommendations(), 'Experience analytics updated');
});
document.getElementById('btn-open-scaffold').addEventListener('click', () => {
  document.getElementById('dlg-scaffold').showModal();
});
document.getElementById('form-scaffold').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  await runMcpAction(
    () => api.generateMcpScaffold({ serverId: f.elements.serverId.value, serverName: f.elements.serverName.value }),
    'Generated isolated custom MCP scaffold in sandbox/generated/'
  );
  f.reset();
  document.getElementById('dlg-scaffold').close();
});
document.getElementById('btn-open-prompt-proposal').addEventListener('click', async () => {
  const activeVer = snapshot?.promptVersions?.activeVersion || 'v1';
  const current = await api.getPromptContent(activeVer);
  const f = document.getElementById('form-prompt-proposal');
  f.elements.newPromptContent.value = current || '';
  document.getElementById('dlg-prompt-proposal').showModal();
});
document.getElementById('form-prompt-proposal').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  await runMcpAction(
    () =>
      api.proposePromptUpdate({
        title: f.elements.title.value,
        description: f.elements.description.value,
        newPromptContent: f.elements.newPromptContent.value,
      }),
    'Created draft prompt proposal'
  );
  document.getElementById('dlg-prompt-proposal').close();
});
document.getElementById('form-feedback').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  await runMcpAction(
    () =>
      api.submitFeedback({
        experienceId: f.elements.experienceId.value,
        rating: f.elements.rating.value,
        comment: f.elements.comment.value,
      }),
    'Feedback recorded into Experience Learning Engine'
  );
  f.reset();
  document.getElementById('dlg-feedback').close();
});

// High-risk approval modal
document.getElementById('btn-confirm-approval').addEventListener('click', async () => {
  if (!activeApprovalRequest) return;
  const id = activeApprovalRequest.id;
  activeApprovalRequest = null;
  document.getElementById('dlg-approval').close();
  await api.resolveApproval(id, true);
});
document.getElementById('btn-deny-approval').addEventListener('click', async () => {
  if (!activeApprovalRequest) return;
  const id = activeApprovalRequest.id;
  activeApprovalRequest = null;
  document.getElementById('dlg-approval').close();
  await api.resolveApproval(id, false);
});

// Network online/offline listeners forwarded to Automatic MCP Connection Engine
window.addEventListener('online', () => {
  void api.notifyNetworkStatus(true);
  showToast('Network connectivity restored — checking eligible remote MCP servers.');
});
window.addEventListener('offline', () => {
  void api.notifyNetworkStatus(false);
  showToast('Network offline detected.', 'warn');
});

// ==================== BOOTSTRAP ====================
api.onSnapshot((snap) => renderSnapshot(snap));
api.onApprovalRequested((req) => {
  activeApprovalRequest = req;
  document.getElementById('dlg-approval-body').replaceChildren(
    el('strong', { textContent: `${req.serverName} → ${req.toolName} (${req.riskLevel.toUpperCase()} RISK)` }),
    el('div', { textContent: req.reason }),
    el('pre', { className: 'schema-pre', textContent: JSON.stringify(req.argsPreview, null, 2) })
  );
  const dlg = document.getElementById('dlg-approval');
  if (!dlg.open) dlg.showModal();
  showToast(`Approval required for ${req.serverId}.${req.toolName}`, 'warn');
});
api.onAuthRequired((evt) => {
  showToast(`Auth required for ${evt.serverName}: configure ${evt.secretName} in Security → Secret Vault.`, 'warn');
});

if (api.getConversations) {
  void api.getConversations().then((saved) => {
    if (Array.isArray(saved) && saved.length > 0) {
      chatMessages.splice(0, chatMessages.length, ...saved);
    }
    renderChat();
  }).catch(() => renderChat());
} else {
  renderChat();
}
requestAnimationFrame(animateHud);
void api.getSnapshot().then((snap) => renderSnapshot(snap));
