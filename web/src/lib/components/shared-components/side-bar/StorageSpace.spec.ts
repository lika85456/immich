import { authManager } from '#lib/managers/auth-manager.svelte.ts';
import { test } from '#test/unit/fixtures.ts';
import { expect } from 'vitest';
import { page } from 'vitest/browser';
import StorageSpace from './StorageSpace.svelte';

test('shows personal S3 usage without a cache capacity or meter', async ({ data, render, settle }) => {
  data.storage.storageBackend = 's3';
  data.user.quotaUsageInBytes = 3 * 1024 ** 3;
  await render(StorageSpace, () => authManager.load());
  await settle();
  await expect.element(page.getByText('3 GiB · S3')).toBeVisible();
  await expect.element(page.getByRole('meter')).not.toBeInTheDocument();
});

test('shows the assigned S3 quota instead of the staging volume', async ({ data, render, settle }) => {
  data.storage.storageBackend = 's3';
  data.user.quotaSizeInBytes = 200 * 1024 ** 3;
  data.user.quotaUsageInBytes = 50 * 1024 ** 3;
  await render(StorageSpace, () => authManager.load());
  await settle();
  await expect.element(page.getByRole('meter')).toHaveAttribute('aria-valuenow', '0.25');
});

test('shows disk space for local storage without a quota', async ({ data, render, settle }) => {
  data.storage.diskUseRaw = data.storage.diskSizeRaw / 2;
  await render(StorageSpace, () => authManager.load());
  await settle();
  await expect.element(page.getByRole('meter')).toHaveAttribute('aria-valuenow', '0.5');
});
