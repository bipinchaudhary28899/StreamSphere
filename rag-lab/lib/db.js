'use strict';

const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://rag:rag@127.0.0.1:5433/rag',
});

// pgvector's text format is '[0.1,0.2,...]', which is exactly what JSON.stringify
// produces for an array of numbers. Cast it in SQL with $1::vector.
const toVector = (numbers) => JSON.stringify(numbers);

module.exports = { pool, toVector };
