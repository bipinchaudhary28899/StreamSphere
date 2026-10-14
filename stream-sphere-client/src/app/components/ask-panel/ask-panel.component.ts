import { Component, EventEmitter, Input, OnChanges, OnDestroy, OnInit, Output, SimpleChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { MatIconModule } from '@angular/material/icon';
import { Subscription } from 'rxjs';
import { AskResult, AskService, AskSource } from '../../services/ask.service';
import { AuthService } from '../../services/auth.service';

/** The answer split into plain text and [n] citations, so citations render as buttons. */
interface AnswerPart {
  text?: string;
  source?: AskSource;
}

@Component({
  selector: 'app-ask-panel',
  standalone: true,
  imports: [CommonModule, FormsModule, MatIconModule],
  templateUrl: './ask-panel.component.html',
  styleUrls: ['./ask-panel.component.css'],
})
export class AskPanelComponent implements OnInit, OnChanges, OnDestroy {
  /** Set: questions are about this video only. Unset: across all videos. */
  @Input() videoId?: string;
  /** A cited moment in this same video was picked: seek the player there (seconds). */
  @Output() seek = new EventEmitter<number>();

  readonly maxLength = 500;
  question = '';
  asking = false;
  error: string | null = null;
  result: AskResult | null = null;
  parts: AnswerPart[] = [];
  isLoggedIn = false;

  private subs = new Subscription();
  private request?: Subscription;

  constructor(
    private askService: AskService,
    private authService: AuthService,
    private router: Router,
  ) {}

  ngOnInit(): void {
    this.subs.add(this.authService.getLoginState().subscribe(loggedIn => (this.isLoggedIn = loggedIn)));
  }

  ngOnChanges(changes: SimpleChanges): void {
    // The watch page keeps this component when switching videos: start fresh
    if (changes['videoId'] && !changes['videoId'].firstChange) this.reset();
  }

  ngOnDestroy(): void {
    this.subs.unsubscribe();
    this.request?.unsubscribe();
  }

  submit(): void {
    const question = this.question.trim();
    if (!question || this.asking) return;

    this.asking = true;
    this.error = null;
    this.result = null;
    this.parts = [];
    this.request?.unsubscribe();
    this.request = this.askService.ask(question, this.videoId).subscribe({
      next: (result) => {
        this.asking = false;
        this.result = result;
        this.parts = splitAnswer(result);
      },
      error: (err: HttpErrorResponse) => {
        this.asking = false;
        this.error = errorMessage(err);
      },
    });
  }

  /** Same video: seek in place. Another video: open it at that moment. */
  open(source: AskSource): void {
    if (source.videoId === this.videoId) {
      this.seek.emit(source.startSec);
    } else {
      this.router.navigate(['/video', source.videoId], { queryParams: { t: source.startSec } });
    }
  }

  formatTime(seconds: number): string {
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  private reset(): void {
    this.request?.unsubscribe();
    this.question = '';
    this.asking = false;
    this.error = null;
    this.result = null;
    this.parts = [];
  }
}

function splitAnswer(result: AskResult): AnswerPart[] {
  const byNumber = new Map(result.sources.map(s => [s.n, s]));
  return result.answer
    .split(/(\[\d+\])/)
    .filter(Boolean)
    .map(piece => {
      const cited = /^\[(\d+)\]$/.exec(piece);
      const source = cited ? byNumber.get(Number(cited[1])) : undefined;
      return source ? { source } : { text: piece };
    });
}

function errorMessage(err: HttpErrorResponse): string {
  if (err.status === 429) return err.error?.error || 'Too many questions. Please wait a minute and try again.';
  if (err.status === 503) return "Ask isn't available yet.";
  if (err.status === 404) return 'This video is no longer available.';
  if (err.status === 400) return err.error?.details?.[0]?.message || 'Please check your question and try again.';
  return "Couldn't answer right now. Please try again.";
}
