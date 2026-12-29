// Whose words a message is. Paseo names nobody behind what a plugin sends, and the message id is the one thing of ours
// that arrives with it. `by-person:` says a person wrote the words, so Edit Messages offers its icons on them (`says-who-wrote-it`).

export const BY_PERSON = "by-person:";

export const personMessageId = (): string => `${BY_PERSON}${crypto.randomUUID()}`;

/** Ids for sends that can be asked for again: a repeat after a failed or lost answer keeps its id, because Paseo takes an id only once. */
export class PersonSends {
  private readonly unanswered = new Map<string, string>();

  async send(agentId: string, recording: string, text: string, send: (text: string, options: { messageId: string }) => Promise<unknown>): Promise<void> {
    const key = JSON.stringify([agentId, recording, text]);
    const messageId = this.unanswered.get(key) ?? personMessageId();
    this.unanswered.set(key, messageId);
    await send(text, { messageId });
    this.unanswered.delete(key);
  }
}
