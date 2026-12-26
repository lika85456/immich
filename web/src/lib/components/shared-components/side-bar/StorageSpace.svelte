<script lang="ts">
  import { authManager } from '#lib/managers/auth-manager.svelte.ts';
  import { getStorageQuery } from '#lib/queries/server-info.query.ts';
  import { locale } from '#lib/stores/preferences.store.ts';
  import { getByteUnitString } from '#lib/utils/byte-units.ts';
  import { LoadingSpinner, Meter } from '@immich/ui';
  import { createQuery } from '@tanstack/svelte-query';
  import { t } from 'svelte-i18n';

  const query = createQuery(getStorageQuery);
  const serverInfo = $derived(query.data);

  const quota = $derived(authManager.user.quotaSizeInBytes);
  const isS3 = $derived(serverInfo?.storageBackend === 's3');
  const availableBytes = $derived(quota ?? (isS3 ? undefined : serverInfo?.diskSizeRaw));
  const usedBytes = $derived(
    (quota !== null || isS3 ? authManager.user.quotaUsageInBytes : serverInfo?.diskUseRaw) ?? 0,
  );

  const thresholds = [
    { from: 0.8, className: 'bg-warning' },
    { from: 0.95, className: 'bg-danger' },
  ];
</script>

<div
  class="min-w-52 bg-light-100 p-4 text-sm"
  title={availableBytes === undefined
    ? undefined
    : $t('storage_usage', {
        values: {
          used: getByteUnitString(usedBytes, $locale, 3),
          available: getByteUnitString(availableBytes, $locale, 3),
        },
      })}
>
  {#if !serverInfo}
    <p class="mb-4 font-medium text-immich-dark-gray dark:text-white">{$t('storage')}</p>
    <LoadingSpinner />
  {:else if availableBytes === undefined}
    <div class="flex items-center justify-between gap-2 leading-6">
      <span>{$t('storage')}</span>
      <span>{getByteUnitString(usedBytes, $locale)} · S3</span>
    </div>
  {:else}
    <Meter
      size="tiny"
      class="bg-light-200"
      containerClass="gap-2 leading-6"
      label={$t('storage')}
      valueLabel={$t('storage_usage', {
        values: {
          used: getByteUnitString(usedBytes, $locale),
          available: getByteUnitString(availableBytes, $locale),
        },
      })}
      value={availableBytes ? usedBytes / availableBytes : 0}
      {thresholds}
    />
  {/if}
</div>
