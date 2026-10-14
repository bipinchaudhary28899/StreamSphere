import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../environments/environment';

/** A transcript excerpt the answer cites as [n]. */
export interface AskSource {
  n: number;
  videoId: string;
  title: string;
  thumbnailUrl: string | null;
  startSec: number;
  endSec: number;
}

export interface AskResult {
  status: 'answered' | 'not_found' | 'not_indexed';
  answer: string;
  sources: AskSource[];
}

@Injectable({
  providedIn: 'root'
})
export class AskService {
  private apiUrl = environment.apiUrl;

  constructor(private http: HttpClient) {}

  /** Answers from video transcripts: one video when videoId is given, else all of them. */
  ask(question: string, videoId?: string): Observable<AskResult> {
    return this.http.post<AskResult>(`${this.apiUrl}/ask`, videoId ? { question, videoId } : { question });
  }
}
