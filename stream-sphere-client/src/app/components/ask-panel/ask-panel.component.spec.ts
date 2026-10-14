import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { provideRouter, Router } from '@angular/router';
import { BehaviorSubject, of, throwError } from 'rxjs';
import { AskPanelComponent } from './ask-panel.component';
import { AskResult, AskService } from '../../services/ask.service';
import { AuthService } from '../../services/auth.service';

describe('AskPanelComponent', () => {
  let fixture: ComponentFixture<AskPanelComponent>;
  let component: AskPanelComponent;
  let askService: jasmine.SpyObj<AskService>;
  let loginState: BehaviorSubject<boolean>;

  const answered: AskResult = {
    status: 'answered',
    answer: 'Each segment is 6 seconds long [2].',
    sources: [{ n: 2, videoId: 'v1', title: 'How StreamSphere streams', thumbnailUrl: null, startSec: 45, endSec: 105 }],
  };

  beforeEach(async () => {
    askService = jasmine.createSpyObj('AskService', ['ask']);
    loginState = new BehaviorSubject(true);
    await TestBed.configureTestingModule({
      imports: [AskPanelComponent],
      providers: [
        provideRouter([]),
        { provide: AskService, useValue: askService },
        { provide: AuthService, useValue: { getLoginState: () => loginState.asObservable() } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(AskPanelComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('videoId', 'v1');
    fixture.detectChanges();
  });

  const el = (): HTMLElement => fixture.nativeElement;

  function ask(question: string): void {
    component.question = question;
    component.submit();
    fixture.detectChanges();
  }

  it('asks a signed-out visitor to sign in instead of showing the form', () => {
    loginState.next(false);
    fixture.detectChanges();
    expect(el().querySelector('form')).toBeNull();
    expect(el().textContent).toContain('Sign in to ask questions about this video.');
  });

  it('sends the trimmed question, scoped to this video', () => {
    askService.ask.and.returnValue(of(answered));
    ask('  How long is a segment?  ');
    expect(askService.ask).toHaveBeenCalledWith('How long is a segment?', 'v1');
  });

  it('does not send an empty question', () => {
    ask('   ');
    expect(askService.ask).not.toHaveBeenCalled();
  });

  it('turns each [n] in the answer into a timestamp that seeks this video', () => {
    askService.ask.and.returnValue(of(answered));
    const seeks: number[] = [];
    component.seek.subscribe(s => seeks.push(s));
    ask('How long is a segment?');

    const cite = el().querySelector<HTMLButtonElement>('.ap-cite')!;
    expect(cite.textContent!.trim()).toBe('0:45');
    expect(el().querySelector('.ap-answer')!.textContent).not.toContain('[2]');
    cite.click();
    expect(seeks).toEqual([45]);
  });

  it('opens a cited moment in another video at that time', () => {
    const router = TestBed.inject(Router);
    spyOn(router, 'navigate');
    askService.ask.and.returnValue(of({ ...answered, sources: [{ ...answered.sources[0], videoId: 'v9' }] }));
    ask('How long is a segment?');

    el().querySelector<HTMLButtonElement>('.ap-source')!.click();
    expect(router.navigate).toHaveBeenCalledWith(['/video', 'v9'], { queryParams: { t: 45 } });
  });

  it('shows a not-found answer without citations or sources', () => {
    askService.ask.and.returnValue(of({ status: 'not_found', answer: "I couldn't find that in this video.", sources: [] }));
    ask('Something unrelated?');
    expect(el().querySelector('.ap-answer')!.textContent).toContain("I couldn't find that in this video.");
    expect(el().querySelector('.ap-cite')).toBeNull();
    expect(el().querySelector('.ap-sources')).toBeNull();
  });

  it("shows the server's message when the daily limit is reached", () => {
    askService.ask.and.returnValue(throwError(() => new HttpErrorResponse({
      status: 429,
      error: { error: "You've reached today's limit of 50 questions. Try again tomorrow." },
    })));
    ask('One more?');
    expect(el().querySelector('[role="alert"]')!.textContent).toContain("today's limit");
  });

  it('starts fresh when the watch page switches to another video', () => {
    askService.ask.and.returnValue(of(answered));
    ask('How long is a segment?');
    fixture.componentRef.setInput('videoId', 'v2');
    fixture.detectChanges();
    expect(component.question).toBe('');
    expect(el().querySelector('.ap-result')).toBeNull();
  });
});
