#!/usr/bin/env node

const cmd = process.argv[2] || 'help';

async function run() {
  if (cmd === 'auth') {
    await import('./auth.js');
    return;
  }
  if (cmd === 'run') {
    // pass through args after 'run'
    const { spawn } = await import('node:child_process');
    const args = process.argv.slice(3);
    const p = spawn(process.execPath, ['src/run.js', ...args], { stdio: 'inherit' });
    p.on('exit', (code) => process.exit(code ?? 0));
    return;
  }

  console.log(`Bookmary

Commands:
  node src/cli.js auth
  node src/cli.js run -- --yesterday --limit 200

Or via npm:
  npm run auth
  npm run run -- --yesterday
`);
}

run();
