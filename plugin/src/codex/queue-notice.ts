// The notice a queued owner message hears («В очереди: возьму после …»): a silent reply to it, sent once the HUD
// card landed (see hud-anchor.ts) and only if the message still waits in the queue by then. When the main turn picks
// the message up, its notice is deleted (after the send, if it is still in flight), so no stale «В очереди» stays.

export interface QueueNoticeDeps {
  /** Resolves once replies may go out (the HUD card of the latest owner message landed). Never rejects. */
  settled(): Promise<void>
  /** Whether the message still waits in the queue. */
  isQueued(messageId: number): boolean
  /** Sends `text` as a silent reply to the message. */
  send(text: string, replyTo: number): Promise<{ message_id: number }>
  /** Deletes a notice message. */
  remove(noticeId: number): Promise<void>
  onError?(error: unknown, message: string): void
}

export class QueueNotices {
  // Queued message id -> its notice's message id (undefined when the send failed).
  private readonly notices = new Map<number, Promise<number | undefined>>()

  constructor(private readonly deps: QueueNoticeDeps) {}

  /** Sends the notice for a queued message unless it was taken during the wait; a send error rejects. */
  async notify(messageId: number, text: string): Promise<void> {
    await this.deps.settled()
    if (!this.deps.isQueued(messageId)) return
    const sending = this.deps.send(text, messageId)
    this.notices.set(messageId, sending.then(sent => sent.message_id, () => undefined))
    await sending
  }

  /** The main turn took the message: its notice, if any, is deleted. Never rejects. */
  async pickedUp(messageId: number): Promise<void> {
    const notice = this.notices.get(messageId)
    if (!notice) return
    this.notices.delete(messageId)
    const id = await notice
    if (id === undefined) return
    try { await this.deps.remove(id) } catch (error) {
      this.deps.onError?.(error, 'Could not remove a queue notice')
    }
  }
}
