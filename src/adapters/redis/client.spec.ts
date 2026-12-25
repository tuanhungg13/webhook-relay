import {
  ClientOfflineError,
  ErrorReply,
  MultiErrorReply,
  TimeoutReadError,
} from 'redis';
import { isRedisUnavailable } from './client.js';

/** Lỗi mạng của Node với mã `code`. */
const networkError = (code: string) => Object.assign(new Error(code), { code });

describe('isRedisUnavailable', () => {
  it.each([
    ['client offline', new ClientOfflineError()],
    ['command timed out', new TimeoutReadError(500)],
    ['connection refused', networkError('ECONNREFUSED')],
    ['still loading', new ErrorReply('LOADING Redis is loading the dataset')],
    [
      'memory full',
      new ErrorReply("OOM command not allowed when used memory > 'maxmemory'."),
    ],
    [
      'memory full inside a pipeline',
      new MultiErrorReply([new ErrorReply('OOM command not allowed')], [0]),
    ],
  ])('is true when %s', (_case, error) => {
    expect(isRedisUnavailable(error)).toBe(true);
  });

  // Thử lại những lỗi này là vô ích: phải để lộ ra chứ không chờ mãi.
  it.each([
    ['wrong key type', new ErrorReply('WRONGTYPE Operation against a key')],
    [
      'wrong key type inside a pipeline',
      new MultiErrorReply([new ErrorReply('WRONGTYPE Operation')], [0]),
    ],
    ['a bug in our code', new TypeError('x is undefined')],
    ['not an error', 'boom'],
  ])('is false for %s', (_case, error) => {
    expect(isRedisUnavailable(error)).toBe(false);
  });
});
