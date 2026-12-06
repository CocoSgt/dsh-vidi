/** Audio helpers shared by the speech engines. */

/** Wrap 16 kHz mono s16le PCM in a WAV header. */
export function pcmToWav(pcm: Buffer, rate = 16000): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

/** Some services report language names; the rest of the plugin uses codes. */
export const ISO: Record<string, string> = {
  english: 'en', chinese: 'zh', japanese: 'ja', korean: 'ko', spanish: 'es', french: 'fr', german: 'de', portuguese: 'pt', russian: 'ru',
  italian: 'it', arabic: 'ar', hindi: 'hi', indonesian: 'id', vietnamese: 'vi', thai: 'th', turkish: 'tr', dutch: 'nl', polish: 'pl', ukrainian: 'uk',
}
