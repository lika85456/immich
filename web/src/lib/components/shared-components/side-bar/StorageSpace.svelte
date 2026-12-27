<script lang="ts">
  import { authManager } from '#lib/managers/auth-manager.svelte.ts';
  import { createQuery } from '#lib/queries/client.ts';
  import { getStorageQuery } from '#lib/queries/server-info.query.ts';
  import { locale } from '#lib/stores/preferences.store.ts';
  import { getByteUnitString } from '#lib/utils/byte-units.ts';
  import { LoadingSpinner, Meter } from '@immich/ui';
  import { t } from 'svelte-i18n';

  const hasQuota = $derived(authManager.user.quotaSizeInBytes !== null);
  const showServerStorage = $derived(!hasQuota && authManager.user.isAdmin);
  const isUnlimited = $derived(!hasQuota && !authManager.user.isAdmin);

  const query = createQuery(() => ({ ...getStorageQuery(), enabled: showServerStorage }));
  const serverInfo = $derived(query.data);

  const isS3 = $derived(showServerStorage && serverInfo?.storageBackend === 's3');
  const usedBytes = $derived(
    (hasQuota || isS3 ? authManager.user.quotaUsageInBytes : serverInfo?.diskUseRaw) ?? 0,
  );
  const availableBytes = $derived(
    hasQuota ? (authManager.user.quotaSizeInBytes ?? 0) : isS3 ? undefined : (serverInfo?.diskSizeRaw ?? 0),
  );

  const thresholds = [
    { from: 0.8, className: 'bg-warning' },
    { from: 0.95, className: 'bg-danger' },
  ];

  const getUsageLabel = (maxPrecision?: number) => {
    const used = getByteUnitString(usedBytes, $locale, maxPrecision);
    if (isUnlimited) {
      return $t('storage_usage_unlimited', { values: { used } });
    }
    if (availableBytes === undefined) {
      return `${used} · S3`;
    }

    return $t('storage_usage', {
      values: { used, available: getByteUnitString(availableBytes, $locale, maxPrecision) },
    });
  };
</script>

<div class="min-w-52 bg-light-100 p-4 text-sm" title={availableBytes === undefined ? undefined : getUsageLabel(3)}>
  {#if isUnlimited}
    <div class="flex flex-col gap-2 leading-6">
      <span class="font-medium text-immich-dark-gray dark:text-white">{$t('storage')}</span>
      <div class="flex items-center justify-between">
        <span class="text-gray-500 dark:text-gray-300">{getUsageLabel()}</span>
        <span class="text-xl leading-none" aria-label={$t('unlimited')}>∞</span>
      </div>
    </div>
  {:else if showServerStorage && !serverInfo}
    <p class="mb-4 font-medium text-immich-dark-gray dark:text-white">{$t('storage')}</p>
    <LoadingSpinner />
  {:else if isS3}
    <div class="flex items-center justify-between gap-2 leading-6">
      <span>{$t('storage')}</span>
      <span>{getUsageLabel()}</span>
    </div>
  {:else}
    <Meter
      size="tiny"
      class="bg-light-200"
      containerClass="gap-2 leading-6"
      label={$t('storage')}
      valueLabel={getUsageLabel()}
      value={availableBytes ? usedBytes / availableBytes : 0}
      {thresholds}
    />
  {/if}
</div>
