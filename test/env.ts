import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Loaded before every test file (`node --import ./dist/test/env.js --test ...`): the list of
// Wisdom projects goes to a folder of the test run's own, never the person's home. Child
// processes, test files and the CLI they start, inherit it.
process.env.WISDOM_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-home-'));

// Node's test runner sets FORCE_COLOR for its test processes when it runs at a terminal (npm
// publish runs the tests there), so the CLI the tests start would colour its text. The tests read
// what a pipe gets; the colour test sets these itself.
delete process.env.FORCE_COLOR;
