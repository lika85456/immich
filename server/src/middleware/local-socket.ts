import { mkdirSync, rmSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { deserialize, serialize } from 'node:v8';
import type { Namespace, Server } from 'socket.io';
import { ImmichWorker } from 'src/enum.js';
import type { AppRestartEvent } from 'src/repositories/event.repository.js';

type Message =
  | { type: 'broadcast'; args: Parameters<Namespace['adapter']['broadcast']> }
  | { type: 'event'; args: [string, ...unknown[]]; ack: boolean }
  | { type: 'restart'; state: AppRestartEvent };

const ipcDirectory = '/state/ipc';
const socketPath = (directory: string, worker: ImmichWorker) => join(directory, `${worker}.sock`);

const setDeadline = (socket: Socket) => {
  socket.setTimeout(5000, () => socket.destroy(new Error('Worker IPC timed out')));
};

async function send(path: string, message: Message) {
  const payload = serialize(message);
  const socket = connect(path);
  try {
    setDeadline(socket);
    socket.end(payload);
    return deserialize(await buffer(socket.iterator({ destroyOnReturn: false })));
  } finally {
    socket.destroy();
  }
}

export async function restartWorkers(state: AppRestartEvent, directory = ipcDirectory) {
  const workers = state.isMaintenanceMode ? [ImmichWorker.Api, ImmichWorker.Microservices] : [ImmichWorker.Maintenance];
  await Promise.all(
    workers.map(async (worker) => {
      const response = await send(socketPath(directory, worker), { type: 'restart', state });
      if (response !== 'ok') {
        throw new Error(`Worker ${worker} did not acknowledge restart`);
      }
    }),
  );
}

export function useLocalSocket(
  server: Server,
  worker: ImmichWorker,
  onError: (error: unknown) => void,
  directory = ipcDirectory,
) {
  const namespace = server.of('/');
  const { adapter } = namespace;
  const broadcast = adapter.broadcast.bind(adapter);
  const path = socketPath(directory, worker);
  const peer = worker === ImmichWorker.Api ? ImmichWorker.Microservices : ImmichWorker.Api;
  let pending = Promise.resolve();

  async function receive(socket: Socket) {
    setDeadline(socket);
    const message = deserialize(await buffer(socket.iterator({ destroyOnReturn: false }))) as Message;
    const respond = (response: unknown) => socket.end(serialize(response));
    switch (message.type) {
      case 'broadcast': {
        broadcast(...message.args);
        break;
      }
      case 'event': {
        if (message.ack) {
          namespace._onServerSideEmit([...message.args, respond]);
          return;
        }
        namespace._onServerSideEmit(message.args);
        break;
      }
      case 'restart': {
        server.local.emit('AppRestartV1', message.state);
        namespace._onServerSideEmit(['AppRestart', message.state, respond]);
        return;
      }
    }
    respond('ok');
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  rmSync(path, { force: true });
  const listener = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', onError);
    void receive(socket).catch((error) => {
      socket.destroy();
      onError(error);
    });
  });
  listener.listen(path);

  const forward = (message: Message, ack?: (error: unknown, responses: unknown[]) => void) => {
    pending = pending
      .then(() => send(socketPath(directory, peer), message))
      .then((response) => ack?.(null, [response]))
      .catch((error) => (ack ? ack(error, []) : onError(error)));
  };

  adapter.serverSideEmit = ([event, ...args]) => {
    const ack = typeof args.at(-1) === 'function' ? args.pop() : undefined;
    if (worker === ImmichWorker.Maintenance) {
      ack?.(null, []);
      return;
    }
    forward({ type: 'event', args: [event, ...args], ack: !!ack }, ack);
  };
  adapter.broadcast = (packet, options) => {
    if (worker === ImmichWorker.Microservices && !options.flags?.local) {
      forward({ type: 'broadcast', args: [packet, options] });
    }
    broadcast(packet, options);
  };
  adapter.close = async () => {
    listener.close();
    await pending;
  };
}
