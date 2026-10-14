'use strict';

// 75 → "01:15", 3725 → "1:02:05"
function formatTime(sec) {
  const s   = Math.max(0, Math.floor(sec));
  const h   = Math.floor(s / 3600);
  const m   = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

module.exports = { formatTime };
