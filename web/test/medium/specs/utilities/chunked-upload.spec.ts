import { Route } from '#lib/route.ts';
import { expect, test } from '#test/medium/fixtures.ts';
import { createHash, randomUUID } from 'node:crypto';
import { truncate, writeFile } from 'node:fs/promises';

test('resumes a large file selected in the upload dialog with bounded requests', async ({ page, api }, testInfo) => {
  const name = 'large.mp4';
  const file = testInfo.outputPath(name);
  const mib = 1024 ** 2;
  const size = 101 * mib;
  const hash = createHash('sha1');
  const block = Buffer.alloc(mib);
  for (let index = 0; index < 101; index++) {
    hash.update(block);
  }
  const checksum = hash.digest('hex');
  await writeFile(file, '');
  await truncate(file, size);
  const requests: number[] = [];
  let uploaded = 92 * mib;
  const endpoint = `/api/chunked-upload/${checksum}`;
  await page.route(endpoint, async (route, request) => {
    const headers = request.headers();
    const length = request.postDataBuffer()?.length ?? 0;
    expect(request.method()).toBe('PUT');
    expect(headers['upload-length']).toBe(String(size));
    expect(headers['upload-offset']).toBe(String(requests.length === 0 ? 0 : uploaded));
    requests.push(length);
    uploaded += length;
    await route.fulfill({ json: { size: uploaded } });
  });
  const finish = `${endpoint}/finish`;
  await page.route(finish, (route) => route.fulfill({ status: 201, json: { status: 'created', id: randomUUID() } }));
  try {
    await page.goto(Route.photos());
    const pick = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'upload', exact: true }).click();
    const done = page.waitForResponse(finish);
    const chooser = await pick;
    await chooser.setFiles(file);
    const response = await done;
    expect(response.request().postDataJSON()).toMatchObject({ originalFileName: name, size, checksum });
    expect(requests).toEqual([0, 8 * mib, mib]);
    expect(api.checkBulkUpload).toHaveBeenCalledWith({ body: { assets: [{ id: name, checksum }] } });
  } finally {
    await page.unroute(endpoint);
    await page.unroute(finish);
  }
});
