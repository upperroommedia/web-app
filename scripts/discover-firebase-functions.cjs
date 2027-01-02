#!/usr/bin/env node
// Prints what the Firebase CLI finds in the functions source, as JSON. This is the CLI's own
// internaltesting:functions:discover, which reads the project's settings but never signs in: it
// relies on settings that an earlier command saved on the same computer. A workflow has none.
const { command } = require('firebase-tools/lib/commands/internaltesting-functions-discover.js');
const { requireAuth } = require('firebase-tools/lib/requireAuth.js');

const [project, config] = process.argv.slice(2);
command.before(requireAuth);
command
  .runner()({ project, config, nonInteractive: true })
  .then(
    (found) => process.stdout.write(JSON.stringify(found), () => process.exit(0)),
    (error) => {
      console.error(`The Firebase CLI could not read the functions: ${error.message}`, error.original?.message ?? '');
      process.exit(1);
    }
  );
