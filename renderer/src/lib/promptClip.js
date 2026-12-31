// Older Mandarin packs use generic feedback for a few capture events.
const legacyChinese = {
  pair: 'captured', axis: 'tiltHint', roll: 'tiltHint', frontal: 'tiltHint',
};

export function promptClip(clips, language, name) {
  const directory = `../assets/voice/${language}/`;
  const exact = clips[`${directory}${name}.mp3`];
  if (exact || language !== 'zh') return exact;

  const fallback = legacyChinese[name];
  return fallback ? clips[`${directory}${fallback}.mp3`] : undefined;
}
