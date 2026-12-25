import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { escapeSsmlText, pickNeuralVoice, NEURAL_VOICES } from '../src/brain/neural-tts.js';

describe('Human Neural TTS Voice Engine', () => {
  it('escapes XML/SSML characters safely', () => {
    assert.equal(escapeSsmlText('CPU < 50% & "OK"'), 'CPU &lt; 50% &amp; &quot;OK&quot;');
  });

  it('selects natural human neural voices for Hindi, Marathi, British English, and overrides', () => {
    assert.ok(NEURAL_VOICES.length >= 8);
    assert.equal(pickNeuralVoice('जी सर, मैं सुन रहा हूँ।', 'hi', 'auto'), 'hi-IN-MadhurNeural');
    assert.equal(pickNeuralVoice('होय सर, मी ऐकत आहे.', 'mr', 'auto'), 'mr-IN-ManoharNeural');
    assert.equal(pickNeuralVoice('Chrome is ready, Sir.', 'en', 'auto'), 'en-GB-RyanNeural');
    assert.equal(pickNeuralVoice('Chrome is ready, Sir.', 'en', 'en-IN-PrabhatNeural'), 'en-IN-PrabhatNeural');
    // Falls back gracefully to Devanagari-capable human voice if user chose English-only voice
    assert.equal(pickNeuralVoice('जी सर, बैटरी 80% है।', 'hi', 'en-GB-RyanNeural'), 'hi-IN-MadhurNeural');
    // Multilingual voice handles Devanagari directly
    assert.equal(pickNeuralVoice('जी सर, बैटरी 80% है।', 'hi', 'en-US-AndrewMultilingualNeural'), 'en-US-AndrewMultilingualNeural');
  });
});
