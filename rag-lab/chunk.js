'use strict';

// The chunker lives with the indexer Lambda (stream-sphere-lambda/rag/chunk.js),
// so the lab and production always chunk the same way. Edit it there; its
// tests are next to it (npm test runs them).
module.exports = require('../stream-sphere-lambda/rag/chunk');
