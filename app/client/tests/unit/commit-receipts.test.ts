import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { HttpClient } from '@core/http/http-client';
import { RequestEpoch } from '@core/http/request-epoch';
import { parseCommitIds, responseCommitIds } from '@core/http/commit-receipts';

it('keeps a successful HTTP commit receipt outside decoded data and ignores ambiguous proof', async () => {
  const receipt = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  for (const header of [receipt, `${receipt},${receipt}`, 'request-id']) {
    const client = new HttpClient(
      async () =>
        new Response(JSON.stringify({ value: 1 }), {
          headers: { 'Content-Type': 'application/json', 'X-MP-Commit-Ids': header },
        }),
      new RequestEpoch(),
      { csrfToken: () => 'test', expired: vi.fn() },
    );
    const result = await client.request('/api/fixture', z.object({ value: z.number() }), {
      method: 'PATCH',
    });
    expect(result).toEqual({ value: 1 });
    expect(responseCommitIds(result)).toEqual(header === receipt ? [receipt] : undefined);
    expect(responseCommitIds({ ...result })).toBeUndefined();
  }
  expect(parseCommitIds([receipt, receipt])).toBeUndefined();
});
