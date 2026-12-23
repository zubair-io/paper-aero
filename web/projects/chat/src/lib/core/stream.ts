import { HttpClient, HttpEventType } from '@angular/common/http';
import { Observable } from 'rxjs';
import type { Update } from './types';

/** The browser keeps everything a stream has said, so start a new one before that gets heavy. */
const LONG_ENOUGH = 1_000_000;

/**
 * News from the server as it happens. It goes through HttpClient rather than EventSource, so whatever
 * signs the app's other requests signs this one too. Completes when it's time to connect again.
 */
export function updatesFrom(http: HttpClient, url: string): Observable<Update> {
  return new Observable((subscriber) => {
    let read = 0;
    const request = http
      .get(url, { observe: 'events', reportProgress: true, responseType: 'text' })
      .subscribe({
        next: (event) => {
          if (event.type !== HttpEventType.DownloadProgress || !event.partialText) return;
          const end = event.partialText.lastIndexOf('\n\n');
          if (end < read) return;
          for (const line of event.partialText.slice(read, end).split('\n')) {
            if (line.startsWith('data: ')) subscriber.next(JSON.parse(line.slice(6)) as Update);
          }
          read = end;
          if (read > LONG_ENOUGH) subscriber.complete();
        },
        error: (error: unknown) => subscriber.error(error),
        complete: () => subscriber.complete(),
      });
    return () => request.unsubscribe();
  });
}
