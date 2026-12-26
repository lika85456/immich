import { Route } from '#lib/route.ts';
import { test } from '#test/unit/fixtures.ts';
import { expect } from 'vitest';
import { page } from 'vitest/browser';
import Page from './+page.svelte';
import { load } from './+page.ts';

for (const backend of ['s3', 'local']) {
  test(`checks new quotas against disk capacity only on local storage (${backend})`, async ({
    data,
    router,
    render,
    settle,
  }) => {
    if (backend === 's3') {
      data.storage.storageBackend = 's3';
    }
    await router.goto(Route.newUser());
    await render(Page, load);
    await page.getByRole('spinbutton').fill('200');
    await settle();
    const warning = page.getByText('errors.quota_higher_than_disk_size');
    if (backend === 's3') {
      await expect.element(warning).not.toBeInTheDocument();
    } else {
      await expect.element(warning).toBeVisible();
    }
  });
}
