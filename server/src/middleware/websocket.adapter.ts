import { INestApplicationContext, Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import { ServerOptions } from 'socket.io';
import { useLocalSocket } from 'src/middleware/local-socket.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';

export class WebSocketAdapter extends IoAdapter {
  constructor(private app: INestApplicationContext) {
    super(app);
  }

  createIOServer(port: number, options?: ServerOptions): any {
    const server = super.createIOServer(port, options);
    const config = this.app.get(ConfigRepository);
    if (process.env.IMMICH_MEDIA_BUCKET) {
      const worker = config.getWorker();
      if (worker && (!options?.path || options.path === '/api/socket.io')) {
        const logger = new Logger(WebSocketAdapter.name);
        useLocalSocket(server, worker, (error) => logger.error(`Worker IPC error: ${error}`));
      }
      return server;
    }

    const { redis } = config.getEnv();
    const pubClient = new Redis(redis);
    const subClient = pubClient.duplicate();
    const isImmichSocket = !options?.path || options.path === '/api/socket.io';
    const adapterOpts = {
      key: isImmichSocket ? undefined : `socket.io` + options.path,
    };
    server.adapter(createAdapter(pubClient, subClient, adapterOpts));
    return server;
  }
}
