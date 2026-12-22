// One voice message is one paid transcription. A voice sent during an owner turn is transcribed for a steer; a
// refused steer queues the same update, so its next turn reuses the first answer (or awaits the request still in
// flight). Memory only: a restart between the upload and that turn transcribes again (accepted).
// No size cap: an owner's queue has none, and evicting a held answer pays twice. retain() bounds the memory.

import type { VoiceTranscriptionResult } from '../telegram/media.js'

export class VoiceResults {
  private readonly results = new Map<number, Promise<VoiceTranscriptionResult>>()

  /** The answer for this message; `transcribe` runs only when the message has none yet. */
  once(messageId: number, transcribe: () => Promise<VoiceTranscriptionResult>): Promise<VoiceTranscriptionResult> {
    const known = this.results.get(messageId)
    if (known) return known
    const result = transcribe()
    this.results.set(messageId, result)
    return result
  }

  /** Drops the messages that are done: those `held` no longer knows. */
  retain(held: (messageId: number) => boolean): void {
    for (const messageId of this.results.keys()) if (!held(messageId)) this.results.delete(messageId)
  }
}
