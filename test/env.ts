import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Loaded before every test file (`node --import ./dist/test/env.js --test ...`): the list of
// Wisdom projects goes to a folder of the test run's own, never the person's home. Child
// processes, test files and the CLI they start, inherit it.
process.env.WISDOM_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-home-'));
