import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createLogger } from './logger.js';

const LOGGER_URL = new URL('./logger.ts', import.meta.url).href;
const LINES = 2_000;

describe('createLogger', () => {
  it('keeps every line written before the process is killed hard (OBS-03)', async () => {
    // The child logs a burst and SIGKILLs itself: no exit hook runs, so only lines already
    // written to stdout survive. An asynchronous destination loses most of them.
    const script = `
      import { createLogger } from ${JSON.stringify(LOGGER_URL)};
      const logger = createLogger({ mode: 'test', level: 'info' });
      for (let i = 0; i < ${LINES}; i++) logger.info({ i }, 'line');
      process.kill(process.pid, 'SIGKILL');
    `;
    const stdout = await runUntilKilled(script);

    expect(stdout.trim().split('\n')).toHaveLength(LINES);
  });

  /** Log một lỗi dưới khóa `err`, trả về dòng log thô và trường `err` đã đọc lại. */
  function logError(err: unknown) {
    let raw = '';
    const write = (line: string) => (raw += line);
    createLogger({ mode: 'test', level: 'info' }, { write }).error(
      { err },
      'x',
    );
    return { raw, err: (JSON.parse(raw) as { err: object }).err };
  }

  // Lỗi của `pg` mang `detail` (nguyên dòng dữ liệu, có thể có secret) và `client` (cả kết nối).
  it('keeps only type, code, message and stack of an error, causes included (SEC-13)', () => {
    const cause = Object.assign(new Error('violates check constraint'), {
      detail: 'Failing row contains (whsec_in_cause)',
    });
    const { raw, err } = logError(
      Object.assign(new TypeError('insert failed', { cause }), {
        code: '23514',
        detail: 'Failing row contains (whsec_in_detail)',
        client: { password: 'hunter2' },
      }),
    );
    expect(Object.keys(err).sort()).toEqual([
      'code',
      'message',
      'stack',
      'type',
    ]);
    expect(err).toMatchObject({
      type: 'TypeError',
      code: '23514',
      message: 'insert failed: violates check constraint',
    });
    expect(raw).not.toMatch(/whsec_|hunter2/);
  });

  it('logs a rejection reason that is not an Error as text only', () => {
    expect(logError('boom').err).toEqual({ message: 'boom' });
    expect(logError({ secret: 'whsec_x' }).raw).not.toContain('whsec_x');
  });
});

async function runUntilKilled(script: string): Promise<string> {
  try {
    await promisify(execFile)(process.execPath, [
      '--input-type=module',
      '-e',
      script,
    ]);
  } catch (error) {
    // Windows reports the kill as exit code 1 without a signal; a crash would write to stderr.
    const { stdout, stderr } = error as { stdout: string; stderr: string };
    if (stderr) throw error;
    return stdout;
  }
  throw new Error('child process was expected to be killed');
}
