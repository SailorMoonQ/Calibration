import { useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

// Prompt files ship with the app. Changing the UI language also changes the
// voice, independently of phone microphone commands.
const clips = import.meta.glob('../assets/voice/*/*.mp3', {
  eager: true, query: '?url', import: 'default',
});

const chineseFallback = {
  pair: 'captured', axis: 'tiltHint', roll: 'tiltHint', frontal: 'tiltHint',
};
const events = new Set(['captured', 'pair', 'allCovered', 'solveStart', 'solveOk', 'solveFail']);

export function useVoicePrompts(enabled, setStatus) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage;
  const player = useRef(null);
  const lastSpoke = useRef({});
  const lastError = useRef('');
  const report = useRef(setStatus);
  useEffect(() => { report.current = setStatus; }, [setStatus]);

  useEffect(() => {
    if (!enabled) return;
    const audio = new Audio();
    player.current = audio;
    lastSpoke.current = {};
    lastError.current = '';
    return () => {
      audio.onended = null;
      audio.pause();
      player.current = null;
    };
  }, [enabled, language]);

  return useCallback((name, minGapMs = 0) => {
    const audio = player.current;
    if (!audio || (!audio.paused && !events.has(name))) return;
    const key = language === 'zh' ? chineseFallback[name] ?? name : name;
    const src = clips[`../assets/voice/${language}/${key}.mp3`];
    // Some English instructions have only a visual translation.
    if (!src) return;
    const now = performance.now();
    if (now - (lastSpoke.current[key] ?? -Infinity) < minGapMs) return;
    lastSpoke.current[key] = now;

    const play = () => {
      audio.onended = null;
      audio.src = src;
      audio.play().catch(error => {
        if (error.name === 'AbortError' || player.current !== audio) return;
        const message = error.message || error.name;
        if (message === lastError.current) return;
        lastError.current = message;
        report.current(t('intrinsics.voicePlayFailed', { name, error: message }), true);
      });
    };
    // Finish the active phrase. Only the latest completion event is relevant.
    if (audio.paused) play();
    else audio.onended = play;
  }, [language, t]);
}

// Keyword → action map (Chinese). Matched as substrings against the transcript
// so "拍一下照" still fires "拍照".
const KEYWORDS = [
  { action: 'snap',  words: ['拍照', '拍照片', '采集', '抓拍', '拍一张', '拍'] },
  { action: 'solve', words: ['标定', '开始标定', '计算'] },
  { action: 'undo',  words: ['撤销', '撤回'] },
  { action: 'drop',  words: ['删除', '删掉', '丢弃'] },
];

export function voiceSupported() {
  return typeof window !== 'undefined'
    && !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}

// Build a keyword recognizer. Returns { start, stop, supported }. `onCommand` is
// called with an action string ('snap' | 'solve' | 'undo' | 'drop'). `onState`
// reports lifecycle ('listening' | 'stopped' | 'error:<reason>') for the UI.
export function createVoiceRecognizer({ onCommand, onState } = {}) {
  const Ctor = typeof window !== 'undefined'
    && (window.SpeechRecognition || window.webkitSpeechRecognition);
  if (!Ctor) return { start() {}, stop() {}, supported: false };

  let rec = null;
  let running = false;
  let stopping = false;
  let lastFire = 0;

  const match = (text) => {
    const s = text.toLowerCase();
    for (const { action, words } of KEYWORDS) {
      if (words.some(w => s.includes(w))) return action;
    }
    return null;
  };

  const build = () => {
    const r = new Ctor();
    r.lang = 'zh-CN';
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    r.onresult = (ev) => {
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const txt = ev.results[i][0]?.transcript || '';
        const action = match(txt);
        if (!action) continue;
        const now = Date.now();
        if (now - lastFire < 1200) return;   // debounce repeated/echoed phrases
        lastFire = now;
        try { onCommand?.(action); } catch { /* swallow */ }
        return;
      }
    };
    r.onerror = (e) => { onState?.(`error:${e.error || 'unknown'}`); };
    r.onend = () => {
      // Chromium ends continuous recognition periodically; restart unless asked to stop.
      if (running && !stopping) { try { r.start(); } catch { /* retry on next end */ } }
      else onState?.('stopped');
    };
    return r;
  };

  return {
    supported: true,
    start() {
      if (running) return;
      running = true; stopping = false;
      rec = build();
      try { rec.start(); onState?.('listening'); }
      catch (e) { running = false; onState?.(`error:${e.message || 'start'}`); }
    },
    stop() {
      stopping = true; running = false;
      try { rec?.stop(); } catch { /* ignore */ }
      rec = null;
    },
  };
}
