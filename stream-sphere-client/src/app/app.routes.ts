import { Routes } from '@angular/router';
import { AuthGuard } from './auth.guard';

export const routes: Routes = [
  { path: '', redirectTo: 'home', pathMatch: 'full' },

  // Home (keep eager for fast load)
  {
    path: 'home',
    loadComponent: () =>
      import('./components/video-list/video-list.component')
        .then(c => c.VideoListComponent)
  },

  {
    path: 'home/:userId',
    loadComponent: () =>
      import('./components/video-list/video-list.component')
        .then(c => c.VideoListComponent),
    canActivate: [AuthGuard]
  },

  // Lazy loaded protected routes
  {
    path: 'upload',
    loadComponent: () =>
      import('./components/upload-video/upload-video.component')
        .then(c => c.UploadVideoComponent),
    canActivate: [AuthGuard]
  },

  {
    path: 'user-profile',
    loadComponent: () =>
      import('./components/user-profile/user-profile.component')
        .then(c => c.UserProfileComponent),
    canActivate: [AuthGuard]
  },

  {
    path: 'video/:id',
    loadComponent: () =>
      import('./components/video-player/video-player.component')
        .then(c => c.VideoPlayerComponent)
  },
  {
  path: 'history',
  loadComponent: () =>
    import('./components/watch-history/watch-history.component')
      .then(c => c.WatchHistoryComponent),
  canActivate: [AuthGuard]
},

  // Ask across all videos. Not guarded: signed-out visitors see a sign-in nudge
  {
    path: 'ask',
    loadComponent: () =>
      import('./components/ask-page/ask-page.component')
        .then(c => c.AskPageComponent)
  },

  {
    path: 'admin',
    loadComponent: () =>
      import('./components/admin-dashboard/admin-dashboard.component')
        .then(c => c.AdminDashboardComponent),
    canActivate: [AuthGuard]
  },

  { path: '**', redirectTo: 'home' }
];