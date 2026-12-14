import assert from 'node:assert/strict';
import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listChoiceApproval, pageReviewApproval, recoveryApproval, redirectApproval } from '../page-review-contract.ts';

const pkg = fileURLToPath(new URL('../', import.meta.url));
const site = { relationship: 'different', senderHost: 'offers.example.org', destinationHost: 'mail.example.net',
  senderSite: 'example.org', destinationSite: 'example.net' };
const redirect = { ...site, destinationHost: 'subscriptions.example.com', step: { kind: 'redirect', sourceHost: site.destinationHost } };
const recovery = { ...site, step: { kind: 'recovery', legacy: true } };
const choice = { ...site, step: { kind: 'list_choice', position: 2, label: 'Workshop updates' } };

export async function installUnsubscribeReview({ root, cli }) {
  const directory = join(root, 'email-unsubscribe');
  await mkdir(directory);
  for (const path of ['app.tsx', 'app.css', 'page-review-contract.ts', 'components', 'lib', 'package-lock.json'])
    await cp(join(pkg, path), join(directory, path), { recursive: true });
  await symlink(join(pkg, 'node_modules'), join(directory, 'node_modules'));
  const manifest = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'));
  manifest.bb = { ...manifest.bb, skills: [], server: './synthetic-server.ts' };
  await writeFile(join(directory, 'package.json'), JSON.stringify(manifest));
  // Use the real BB interaction transport and renderer with a provider-free server.
  await writeFile(join(directory, 'synthetic-server.ts'), `
import { z } from 'zod';
import { pageReviewRenderer, pageReviewApproval } from './page-review-contract.ts';
export default bb => bb.rpc.register({
  openReview: { input: z.object({
    threadId: z.string(), cards: z.array(z.object({ title: z.string(), payload: z.unknown() })),
  }), output: z.array(z.unknown()) },
}, {
  async openReview({ threadId, cards }) {
    const results = [];
    for (const { title, payload } of cards) {
      const result = await bb.ui.requestInput({ threadId, rendererId: pageReviewRenderer, title, payload, timeoutMs: 30000 });
      results.push(result);
      if (result.outcome !== 'submitted' || result.value !== pageReviewApproval) break;
    }
    return results;
  },
});`);
  await cli('plugin', 'install', directory, '--yes', '--json');
}

export async function renderedUnsubscribeReview({ page, base, root, artifacts, cli }) {
  const personal = JSON.parse(await cli('project', 'list', '--include-personal', '--json')).find(project => project.kind === 'personal');
  const { id } = JSON.parse(await cli('thread', 'spawn', '--project', personal.id, '--prompt', 'Synthetic unsubscribe fixture', '--json'));
  await page.goto(base + '/settings/plugins/email-unsubscribe');
  assert.equal(await page.locator('.unsubscribe-page-review').count(), 0);
  await page.goto(base + '/threads/' + id);
  const card = page.locator('.unsubscribe-page-review');
  const skip = card.getByRole('button', { name: 'Skip', exact: true });
  let ordinal = 0;
  async function request(...cards) {
    const path = join(root, 'unsubscribe-fixture.json');
    await writeFile(path, JSON.stringify({ threadId: id, cards: cards.map(payload => ({ title: 'Synthetic review ' + ++ordinal, payload })) }));
    const result = cli('plugin', 'rpc', 'call', 'email-unsubscribe', 'openReview', '--input-file', path, '--json')
      .then(JSON.parse).then(value => value.result ?? value);
    return { result };
  }
  async function check(result, ...approved) {
    const replies = await result;
    assert.deepEqual(replies.map(reply => reply.outcome === 'submitted' ? reply.value : reply.outcome), approved);
    await card.waitFor({ state: 'hidden' });
  }
  const snapshot = async name => {
    await page.screenshot({ path: join(artifacts, 'unsubscribe-' + name + '.png') });
    assert.ok(await card.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  };

  const bad = await request({ destinationHost: 'https://site.example.net/path' });
  await card.getByRole('alert').filter({ hasText: 'could not be displayed' }).waitFor();
  assert.deepEqual(await card.getByRole('button').allTextContents(), ['Skip']);
  await snapshot('invalid-desktop');
  await skip.press('Enter');
  await check(bad.result, 'cancelled');

  const twoDecisions = await request(site, redirect);
  await card.getByText('example.net', { exact: true }).waitFor();
  const details = card.getByText('Website details', { exact: true });
  await details.press('Enter');
  await card.getByText(site.destinationHost, { exact: true }).waitFor();
  const accept = card.getByRole('button', { name: 'Unsubscribe', exact: true });
  await skip.focus();
  await page.keyboard.press('Tab');
  await accept.and(page.locator(':focus-visible')).waitFor();
  const sent = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**/interactions/*/respond', async route => {
    sent.resolve(route.request().postDataJSON());
    await release.promise;
    await route.fulfill({ status: 503 });
  }, { times: 1 });
  await page.keyboard.press('Enter');
  try {
    assert.deepEqual(await sent.promise, { value: pageReviewApproval });
    assert.ok(await accept.isDisabled());
    assert.ok(await skip.isDisabled());
    await snapshot('pending-desktop');
  } finally { release.resolve(); }
  await card.getByRole('alert').filter({ hasText: 'Check whether this review is still open' }).waitFor();
  await snapshot('retry-desktop');
  await accept.press('Enter');
  await page.setViewportSize({ width: 360, height: 820 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await card.getByText(redirect.destinationHost, { exact: true }).waitFor();
  await card.getByText(site.destinationHost, { exact: true }).waitFor();
  await snapshot('redirect-narrow');
  await card.getByRole('button', { name: 'Continue and unsubscribe' }).press('Enter');
  await check(twoDecisions.result, pageReviewApproval, redirectApproval);

  const revisit = await request(recovery);
  await card.getByText(/The previous visit may have changed your subscription/).waitFor();
  await snapshot('recovery-narrow');
  await card.getByRole('button', { name: 'Visit again and unsubscribe' }).press('Enter');
  await check(revisit.result, recoveryApproval);

  const list = await request(choice);
  await card.getByText('“Workshop updates”', { exact: true }).waitFor();
  await card.getByRole('button', { name: 'Unsubscribe from this list' }).press('Enter');
  await check(list.result, listChoiceApproval);
}
