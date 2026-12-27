import { defaults } from 'src/dtos/config.dto.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';

describe('Durable Stack predictions', () => {
  const request = vi.fn();
  const logger = { setContext: vi.fn(), log: vi.fn(), warn: vi.fn() } as unknown as LoggingRepository;
  const repository = new MachineLearningRepository(logger);

  beforeEach(() => {
    vi.stubEnv('IMMICH_MEDIA_BUCKET', 'test');
    vi.stubGlobal('fetch', request.mockReset());
    repository.setup({
      ...defaults.machineLearning,
      urls: ['http://localhost/'],
      availabilityChecks: { ...defaults.machineLearning.availabilityChecks, enabled: false },
    });
  });

  afterEach(() => {
    repository.teardown();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('replays a prediction after a gateway failure', async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 502 })).mockResolvedValueOnce(Response.json({ clip: 'ok' }));
    await expect(repository.encodeText('test', { modelName: 'test' })).resolves.toBe('ok');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not replay invalid input', async () => {
    request.mockResolvedValue(new Response(null, { status: 400 }));
    await expect(repository.encodeText('test', { modelName: 'test' })).rejects.toThrow('failed for all URLs');
    expect(request).toHaveBeenCalledTimes(1);
  });
});
