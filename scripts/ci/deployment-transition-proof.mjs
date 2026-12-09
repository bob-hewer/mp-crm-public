import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const memberEmail = 'member@restoreqa.example.org';
const newEmail = 'after-upgrade@restoreqa.example.org';
const itemPath = (id) => `/api/records/RestoreItem/${id}`;
const versionOf = (record) => ({
  expectedVersion: record.version,
  modelRevision: record.modelRevision,
});

export const clearFixtureDeploymentState = [
  'run',
  '--rm',
  '--no-deps',
  '-T',
  'install',
  'python',
  '-c',
  'from pathlib import Path\n' +
    'from shutil import rmtree\n' +
    'for path in Path("/data/deploy").iterdir():\n' +
    '    if path.is_dir() and not path.is_symlink():\n' +
    '        rmtree(path)\n' +
    '    else:\n' +
    '        path.unlink()\n',
];

function invitationToken(url) {
  const token = new URLSearchParams(new URL(url).hash.slice(1)).get('token');
  assert.ok(token, 'Account command must return its one-use link');
  return token;
}

export async function proveTransition({
  route,
  deploy,
  request,
  login,
  fileManifest,
  item,
  member,
  attachment,
  doomed,
  password,
}) {
  const [, upgrade, rollback] = route;
  await deploy(upgrade);
  const { headers } = await login();
  const original = await request(itemPath(item.id), { headers });
  assert.deepEqual(
    original.values,
    item.values,
    'Upgrade preserves the original item',
  );
  assert.equal((await login(memberEmail)).user.id, member.id);
  const originalAttachment = await request(
    `/api/collaboration/RestoreItem/attachments/${attachment.id}`,
    { headers },
  );
  const projectMetadata = await request(
    '/api/metadata/objects/RestoreProject',
    { headers },
  );
  const newParent = await request('/api/records/RestoreProject', {
    method: 'POST',
    headers,
    status: 201,
    body: {
      modelRevision: projectMetadata.modelRevision,
      values: { name: 'Project after upgrade' },
    },
  });
  const created = await request('/api/records/RestoreItem', {
    method: 'POST',
    headers,
    status: 201,
    body: {
      modelRevision: original.modelRevision,
      values: { name: 'Item after upgrade' },
    },
  });
  const currentDoomed = await request(itemPath(doomed.id), { headers });
  await request(itemPath(doomed.id), {
    method: 'DELETE',
    headers,
    body: versionOf(currentDoomed),
  });
  await request('/api/relations/RestoreItem/project/set', {
    method: 'POST',
    headers,
    body: {
      anchor: { objectKey: 'RestoreItem', recordId: item.id },
      target: { objectKey: 'RestoreProject', recordId: newParent.id },
      ...versionOf(original),
    },
  });
  const afterUpgradeContent = Buffer.from(
    'New attachment written after the upgrade\n',
  ).toString('base64');
  const newAttachment = await request(
    '/api/collaboration/RestoreItem/attachments',
    {
      method: 'POST',
      headers,
      body: {
        recordId: item.id,
        fieldKey: 'files',
        filename: 'after-upgrade.txt',
        content: afterUpgradeContent,
      },
    },
  );
  const linked = await request(itemPath(item.id), { headers });
  const edited = await request(itemPath(item.id), {
    method: 'PATCH',
    headers,
    body: {
      ...versionOf(linked),
      values: {
        name: 'Edited after upgrade',
        files: [attachment.id, newAttachment.id],
      },
    },
  });
  const { bundle } = await request('/api/admin/configuration/export', {
    headers,
  });
  const newNavigation = {
    id: randomUUID(),
    parentId: null,
    kind: 'object',
    label: 'Navigation added after upgrade',
    objectKey: 'RestoreProject',
  };
  bundle.navigation = [...(bundle.navigation ?? []), newNavigation];
  const plan = await request('/api/admin/configuration/plan', {
    method: 'POST',
    headers,
    body: { bundle },
  });
  await request('/api/admin/configuration/publish', {
    method: 'POST',
    headers,
    body: {
      bundle,
      expectedRevision: plan.baseRevision,
      expectedSourceDigest: plan.sourceDigest,
    },
  });
  const invitation = await request('/api/iam/invitations', {
    method: 'POST',
    headers,
    status: 201,
    body: {
      email: newEmail,
      values: { displayName: 'Member added after upgrade' },
    },
  });
  await request('/api/auth/invitations/accept', {
    method: 'POST',
    status: 204,
    body: {
      token: invitationToken(invitation.url),
      expectedVersion: invitation.user.version,
      values: {
        displayName: 'Member added after upgrade',
        username: 'upgrade_member',
      },
      password,
      passwordConfirmation: password,
    },
  });
  const changedPassword = randomUUID() + randomUUID();
  const currentMember = await request(`/api/iam/users/${member.id}`, {
    headers,
  });
  const reset = await request(`/api/iam/users/${member.id}/password-reset`, {
    method: 'POST',
    status: 201,
    headers,
    body: { expectedVersion: currentMember.version },
  });
  await request('/api/auth/password-resets/accept', {
    method: 'POST',
    status: 204,
    body: {
      token: invitationToken(reset.url),
      username: 'restoreqa_member',
      password: changedPassword,
      passwordConfirmation: changedPassword,
    },
  });
  const disk = fileManifest();
  if (rollback) await deploy(rollback);
  const after = await login();
  const currentItem = await request(itemPath(item.id), {
    headers: after.headers,
  });
  assert.equal(currentItem.version, edited.version);
  assert.equal(currentItem.values.name, 'Edited after upgrade');
  const currentLink = await request(
    '/api/relations/RestoreItem/project/query',
    {
      method: 'POST',
      headers: after.headers,
      body: { anchor: { objectKey: 'RestoreItem', recordId: item.id } },
    },
  );
  assert.deepEqual(
    currentLink.items.map((row) => row.id),
    [newParent.id],
    'Current relation target survives',
  );
  assert.deepEqual(currentItem.values.files, [attachment.id, newAttachment.id]);
  const currentCreated = await request(itemPath(created.id), {
    headers: after.headers,
  });
  assert.equal(currentCreated.values.name, created.values.name);
  const currentParent = await request(
    `/api/records/RestoreProject/${newParent.id}`,
    { headers: after.headers },
  );
  assert.equal(currentParent.values.name, newParent.values.name);
  await request(itemPath(doomed.id), { headers: after.headers, status: 404 });
  for (const [id, content] of [
    [attachment.id, originalAttachment.content],
    [newAttachment.id, afterUpgradeContent],
  ]) {
    const record = await request(
      `/api/collaboration/RestoreItem/attachments/${id}`,
      { headers: after.headers },
    );
    assert.equal(record.content, content);
  }
  const afterDisk = fileManifest();
  for (const [path, content] of Object.entries(disk))
    if (path.startsWith('files/')) assert.equal(afterDisk[path], content, path);
  const afterConfiguration = await request('/api/admin/configuration/export', {
    headers: after.headers,
  });
  assert.ok(
    afterConfiguration.bundle.navigation.some(
      ({ id, label }) =>
        id === newNavigation.id && label === newNavigation.label,
    ),
  );
  assert.equal((await login(newEmail)).user.id, invitation.user.id);
  assert.equal((await login(memberEmail, changedPassword)).user.id, member.id);
  await request('/api/auth/login', {
    method: 'POST',
    status: 401,
    body: { email: memberEmail, password },
  });
  assert.deepEqual(await request('/api/auth/setup'), { pending: false });
  const written = await request(itemPath(item.id), {
    method: 'PATCH',
    headers: after.headers,
    body: {
      ...versionOf(currentItem),
      values: { name: 'Write on the verified version' },
    },
  });
  assert.equal(written.values.name, 'Write on the verified version');
}
