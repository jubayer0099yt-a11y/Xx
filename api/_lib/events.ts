import { EventEmitter } from 'events';
import { StoredContactMessage } from './storage.js';

export type ContactInboxEvent =
  | { type: 'created'; message: StoredContactMessage }
  | { type: 'updated'; message: StoredContactMessage }
  | { type: 'deleted'; id: string };

const emitter = new EventEmitter();
emitter.setMaxListeners(100);

const EVENT_NAME = 'contact-inbox-event';

export function emitContactInboxEvent(event: ContactInboxEvent): void {
  emitter.emit(EVENT_NAME, event);
}

export function subscribeContactInboxEvents(
  listener: (event: ContactInboxEvent) => void
): () => void {
  emitter.on(EVENT_NAME, listener);
  return () => {
    emitter.off(EVENT_NAME, listener);
  };
}
