import { Component } from '@angular/core';
import { AskPanelComponent } from '../ask-panel/ask-panel.component';

/** /ask — questions across every video's transcript */
@Component({
  selector: 'app-ask-page',
  standalone: true,
  imports: [AskPanelComponent],
  templateUrl: './ask-page.component.html',
  styleUrls: ['./ask-page.component.css'],
})
export class AskPageComponent {}
