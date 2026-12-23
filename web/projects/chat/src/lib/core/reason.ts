import { HttpErrorResponse } from '@angular/common/http';

export function reason(error: unknown, otherwise: string): string {
  if (error instanceof HttpErrorResponse && typeof error.error?.error === 'string') return error.error.error;
  return otherwise;
}
