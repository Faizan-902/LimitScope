import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { secureFetch } from '../../src/server/inspection/network-guard.js';

const target = 'https://fixture.example.test/data';
test('a mixed DNS answer stops before transport', async () => {
  let calls = 0;
  await assert.rejects(secureFetch(target, {}, {
    resolveHost: async () => ['8.8.8.8', '::ffff:127.0.0.1'],
    requestImpl() { calls++; throw new Error('unexpected request'); },
  }), { code: 'SSRF_BLOCKED_IP' });
  assert.equal(calls, 0);
});

test('redirects return a single response without resolving or requesting Location', async () => {
  for (const statusCode of [301, 302, 303, 307, 308]) {
    const hosts = [], connections = [];
    const result = await secureFetch(target, {}, {
      resolveHost: async host => { hosts.push(host); return ['8.8.8.8']; },
      requestImpl(options, callback) {
        connections.push([options.host, options.servername, options.rejectUnauthorized]);
        const request = new EventEmitter();
        request.end = () => {
          const res = Object.assign(new EventEmitter(), { statusCode, headers: { location: 'https://localhost/' } });
          callback(res);
          res.emit('end');
        };
        return request;
      },
    });
    assert.equal(result.statusCode, statusCode);
    assert.deepEqual(hosts, ['fixture.example.test']);
    assert.deepEqual(connections, [['8.8.8.8', 'fixture.example.test', true]]);
  }
});
