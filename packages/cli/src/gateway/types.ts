/**
 * The gateway's view of a chat platform (Phase 5 §5.2). The gateway core knows nothing about
 * Telegram or any other platform: an adapter turns platform updates into these calls, and
 * splits long text at the platform's limit.
 */

/** A message the gateway sent, so it can be edited later. */
export interface MessageRef {
  chatId: string;
  messageId: string;
}

export interface Button {
  text: string;
  /** Sent back in a button event when pressed; at most 64 bytes. */
  data: string;
}

export interface IncomingMessage {
  chatId: string;
  userId: string;
  /** Display name: first and last name, else the username, else the id. */
  userName: string;
  text: string;
  /** A one-to-one chat with the bot (not a group or channel). */
  private: boolean;
}

export interface ButtonPress {
  chatId: string;
  userId: string;
  userName: string;
  /** The message the button belongs to. */
  ref: MessageRef;
  data: string;
}

export interface AdapterEvents {
  message(m: IncomingMessage): void;
  button(b: ButtonPress): void;
  /** Something went wrong that the gateway should log (network down, bad token). */
  error?(error: Error): void;
}

export interface ChatAdapter {
  readonly platform: string;
  /** Connect and start receiving. Resolves once connected; receiving continues until stop(). */
  start(events: AdapterEvents): Promise<void>;
  stop(): Promise<void>;
  /**
   * Send text, formatted from Fry's Markdown into what the platform supports. Text longer
   * than the platform allows is split into several messages; the ref is the last one's.
   */
  send(chatId: string, text: string): Promise<MessageRef>;
  /** Replace a message's text. Text too long for one message is cut, not split. */
  edit(ref: MessageRef, text: string): Promise<void>;
  /** Show "typing…" for a few seconds. */
  typing(chatId: string): Promise<void>;
  /** Send text with a row of buttons under it (an approval card), or one button a line. */
  ask(chatId: string, text: string, buttons: Button[], stacked?: boolean): Promise<MessageRef>;
  /** Edit a card's text and remove its buttons. */
  settle(ref: MessageRef, text: string): Promise<void>;
  readonly limits: { messageChars: number; minEditMs: number };
}
