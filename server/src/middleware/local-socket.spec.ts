import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from 'socket.io';
import { ImmichWorker } from 'src/enum.js';
import { restartWorkers, useLocalSocket } from 'src/middleware/local-socket.js';

describe('local worker IPC', () => {
  let directory: string;
  let api: Server;
  let microservices: Server;
  const onError = vi.fn();

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'immich-socket-'));
    onError.mockClear();
    api = new Server(createServer().listen(0, '127.0.0.1'));
    microservices = new Server(createServer().listen(0, '127.0.0.1'));
    useLocalSocket(api, ImmichWorker.Api, onError, directory);
    useLocalSocket(microservices, ImmichWorker.Microservices, onError, directory);
  });

  afterEach(async () => {
    await Promise.all([api.close(), microservices.close()]);
    rmSync(directory, { recursive: true });
    expect(onError).not.toHaveBeenCalled();
  });

  it('delivers server events in both directions without echoing', async () => {
    const local = vi.fn();
    const remote = vi.fn();
    const result = vi.fn();
    api.on('ConfigUpdate', local);
    api.on('HlsSessionResult', result);
    microservices.on('ConfigUpdate', remote);
    microservices.on('check', (ack) => ack('ok'));
    api.serverSideEmit('ConfigUpdate', { value: 1 });
    microservices.serverSideEmit('HlsSessionResult', { sessionId: 'a' });
    await vi.waitFor(() => expect(remote).toHaveBeenCalledWith({ value: 1 }));
    await vi.waitFor(() => expect(result).toHaveBeenCalledWith({ sessionId: 'a' }));
    expect(local).not.toHaveBeenCalled();
    await expect(api.serverSideEmitWithAck('check')).resolves.toEqual(['ok']);
  });

  it('forwards client events to the target room through the API socket', async () => {
    const http = api.httpServer;
    if (!http.listening) {
      await once(http, 'listening');
    }
    const { port } = http.address() as AddressInfo;
    const client = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    const messages: string[] = [];
    client.addEventListener('message', ({ data }) => {
      if (data.startsWith('0')) {
        client.send('40');
      } else if (data.startsWith('42')) {
        messages.push(data);
      }
    });
    const [socket] = await once(api, 'connection');
    await socket.join('mine');
    microservices.to('other').emit('private', 'secret');
    microservices.to('mine').emit('asset', { id: 'ok' });
    await vi.waitFor(() => expect(messages).toEqual(['42["asset",{"id":"ok"}]']));
    client.close();
  });

  it('waits for one-shot restart acknowledgements from normal and maintenance workers', async () => {
    const restart = vi.fn((_state, ack) => ack('ok'));
    api.on('AppRestart', restart);
    microservices.on('AppRestart', restart);
    await restartWorkers({ isMaintenanceMode: true }, directory);
    expect(restart).toHaveBeenCalledTimes(2);
    const maintenance = new Server(createServer().listen(0, '127.0.0.1'));
    useLocalSocket(maintenance, ImmichWorker.Maintenance, onError, directory);
    maintenance.on('AppRestart', restart);
    try {
      await restartWorkers({ isMaintenanceMode: false }, directory);
      expect(restart).toHaveBeenCalledTimes(3);
    } finally {
      await maintenance.close();
    }
  });
});
