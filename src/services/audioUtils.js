// Chromium's MediaRecorder only produces webm/ogg containers, and audio/webm is
// not on Gemini's documented list of supported audio types. Rather than gamble
// on it, we decode locally and re-encode as 16 kHz mono WAV, which Gemini
// definitely accepts (and which is what it downsamples to internally anyway).
// Only used by the Gemini path (see gemini.js); Groq Whisper accepts webm directly.

const PREFERRED_RECORDER_TYPES = [
  'audio/webm;codecs=opus',
  'audio/ogg;codecs=opus',
  'audio/webm',
  'audio/ogg',
]

export const pickRecorderMimeType = () => {
  if (typeof MediaRecorder === 'undefined') return ''
  return PREFERRED_RECORDER_TYPES.find((type) => MediaRecorder.isTypeSupported(type)) || ''
}

const encodeWav = (samples, sampleRate) => {
  const buffer = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(buffer)
  const writeString = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i))
  }

  writeString(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  writeString(8, 'WAVE')
  writeString(12, 'fmt ')
  view.setUint32(16, 16, true)               // fmt chunk size
  view.setUint16(20, 1, true)                // PCM
  view.setUint16(22, 1, true)                // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)   // byte rate
  view.setUint16(32, 2, true)                // block align
  view.setUint16(34, 16, true)               // bits per sample
  writeString(36, 'data')
  view.setUint32(40, samples.length * 2, true)

  let offset = 44
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
  }

  return new Blob([buffer], { type: 'audio/wav' })
}

export const blobToWav = async (blob, targetRate = 16000) => {
  const arrayBuffer = await blob.arrayBuffer()
  const ctx = new (window.AudioContext || window.webkitAudioContext)()

  let decoded
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer)
  } catch {
    throw new Error('That recording could not be decoded — try recording again.')
  } finally {
    ctx.close()
  }

  const frames = Math.ceil(decoded.duration * targetRate)
  if (frames < targetRate / 5) throw new Error('Recording was too short to transcribe.')

  // A stereo source connected to a mono destination is downmixed for us.
  const offline = new OfflineAudioContext(1, frames, targetRate)
  const source = offline.createBufferSource()
  source.buffer = decoded
  source.connect(offline.destination)
  source.start()
  const rendered = await offline.startRendering()

  return encodeWav(rendered.getChannelData(0), targetRate)
}

export const blobToBase64 = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader()
  reader.onloadend = () => {
    const result = String(reader.result || '')
    const comma = result.indexOf(',')
    if (comma === -1) reject(new Error('Could not encode the recording.'))
    else resolve(result.slice(comma + 1))
  }
  reader.onerror = () => reject(reader.error || new Error('Could not read the recording.'))
  reader.readAsDataURL(blob)
})
