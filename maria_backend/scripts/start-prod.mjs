import { spawn } from 'node:child_process';

const runMigrationsOnStart = process.env.RUN_MIGRATIONS_ON_START === 'true';
// Index builds on a large production Transaction table can legitimately take
// longer than the old 45-second default. Keep the one-off migration deploy
// alive long enough to finish instead of killing Prisma during startup.
const migrationTimeoutMs = Number(process.env.MIGRATION_TIMEOUT_MS ?? 900_000);

function run(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    console.log(`[start] Running: ${command} ${args.join(' ')}`);
    const child = spawn(command, args, {
      stdio: 'inherit',
      shell: process.platform === 'win32'
    });

    const timeout = setTimeout(() => {
      console.error(`[start] ${command} timed out after ${timeoutMs}ms`);
      child.kill('SIGTERM');
      reject(new Error(`${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });

    child.on('exit', (code, signal) => {
      clearTimeout(timeout);
      if (code === 0) {
        console.log(`[start] ${command} completed successfully`);
        return resolve();
      }

      const exitInfo = code !== null ? `code ${code}` : `signal ${signal}`;
      reject(new Error(`${command} exited with ${exitInfo}`));
    });
  });
}

process.on('uncaughtException', (error) => {
  console.error('[start] uncaught exception', error);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[start] unhandled rejection', reason);
  process.exit(1);
});

console.log('[start] Starting production deployment sequence');

if (runMigrationsOnStart) {
  console.log('[start] RUN_MIGRATIONS_ON_START=true, running migrations');
  // Call the local Prisma CLI through Node directly. The Railpack runtime
  // image includes Node but may not include npm/npx in PATH.
  await run(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], migrationTimeoutMs);
} else {
  console.log('[start] Skipping migrations on app startup');
  console.log('[start] Set RUN_MIGRATIONS_ON_START=true only for a one-off migration deploy');
}

console.log('[start] Starting API server');
// Hostless mounts the application filesystem read-only. AdminJS generates its
// custom frontend entry and bundle during initialize(), so keep those files in
// the writable temporary directory instead of the app's working directory.
process.env.ADMIN_JS_TMP_DIR ??= '/tmp/adminjs';
await import('../dist/server.js');
