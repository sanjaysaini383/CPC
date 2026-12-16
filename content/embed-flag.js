// Runs right before content/unlock.js (isolated world) and content/main.js
// (page world) when they are injected through CPC's "embedded frames"
// registration. That registration matches every frame, so the flag tells the
// next script to stay idle unless it is in a frame inside a page the user has
// unlocked.
globalThis.__cpcEmbedFlag = true;
