import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { AskService } from './ask.service';
import { environment } from '../../environments/environment';

describe('AskService', () => {
  let service: AskService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(AskService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => httpMock.verify());

  it('asks about one video', () => {
    service.ask('Why is it cached?', 'v1').subscribe();
    const req = httpMock.expectOne(`${environment.apiUrl}/ask`);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({ question: 'Why is it cached?', videoId: 'v1' });
    req.flush({ status: 'answered', answer: 'Because [1].', sources: [] });
  });

  it('asks across all videos when no video is given', () => {
    service.ask('Which video covers HLS?').subscribe();
    const req = httpMock.expectOne(`${environment.apiUrl}/ask`);
    expect(req.request.body).toEqual({ question: 'Which video covers HLS?' });
    req.flush({ status: 'not_found', answer: 'Nothing.', sources: [] });
  });
});
