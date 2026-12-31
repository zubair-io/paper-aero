import { httpResource } from '@angular/common/http';
import { computed, inject, type Signal } from '@angular/core';
import { Conversation } from './conversation';
import { Places } from './host';
import type { Picture } from './types';

/** The photos under one answer, also when it's further back than this device has. Null while they're on their way. */
export function photosUnder(message: Signal<string>): Signal<Picture[] | null> {
  const conversation = inject(Conversation);
  const places = inject(Places);
  const here = computed(() => conversation.messages().find(({ id }) => id === message())?.pictures);
  const fetched = httpResource<{ pictures: Picture[] }>(() =>
    here() || !message() ? undefined : places.api(`/messages/${message()}/pictures`),
  );
  return computed(
    () =>
      here() ?? (fetched.hasValue() ? fetched.value().pictures : fetched.error() || !message() ? [] : null),
  );
}
