import assert from 'node:assert/strict';
import test from 'node:test';
import { interfaceFindings } from '../../scripts/check-interface-localization.mjs';

test('finds visible literals in Vue regardless of language', () => {
  const findings = interfaceFindings('example.vue', `
    <script setup lang="ts">const option = { label: 'Save' };</script>
    <template>
      <button title="Guardar" :aria-label="busy ? 'Выполняется' : uiText('save')">保存</button>
      <p>{{ done ? uiText('saved') : 'Encore' }}</p>
    </template>`);
  assert.equal(findings.length, 5);
  for (const word of ['Save', 'Guardar', 'Выполняется', '保存', 'Encore'])
    assert.ok(findings.some((finding) => finding.includes(word)), word);
});

test('checks JavaScript DOM output and background notifications', () => {
  const findings = interfaceFindings('worker.js', `
    self.registration.showNotification('New activity', { body: getTranslation() });
    new Notification(getTranslation(), { body: 'Nouvelles activités' });
    document.title = 'Notifications';
    button.setAttribute('aria-description', '詳細');
    status.textContent = translate('ready');
    console.warn('Internal diagnostic');
  `);
  assert.equal(findings.length, 4);
  assert.ok(findings.some((finding) => finding.includes('notification body: Nouvelles activités')));
});

test('follows locally bound literals to dynamic template labels and render functions', () => {
  const findings = interfaceFindings('example.vue', `
    <script setup lang="ts">const caption = 'Label';
    const alias = caption;
    const render = () => h('span', null, 'Einstellungen');
    </script>
    <template><button :title="alias" v-text="uiText('save')" /></template>`);
  assert.equal(findings.length, 2);
  assert.ok(findings.some((finding) => finding.includes('title: Label')));
  assert.ok(findings.some((finding) => finding.includes('render children: Einstellungen')));
});

test('finds strings in reactive placeholders, render arrays, and direct notifications', () => {
  const findings = interfaceFindings(
    'example.vue',
    `<script setup lang="ts">
      const caption = computed(() => 'Buscar');
      const hint = ref('候補');
      const nodes = () => h('div', null, ['Weiter', h('span')]);
      const notices = useNotifications();
      notices.error('Es ist ein Fehler aufgetreten.');
      notices.success('saved');
    </script><template><input :placeholder="caption" :aria-description="hint" /></template>`,
  );
  assert.equal(findings.length, 4);
});

test('requires a translation for product wording shown in application markup', () => {
  assert.equal(interfaceFindings('example.vue', '<template><p>MP CRM</p></template>').length, 1);
});

test('accepts translation keys, user values, and technical text', () => {
  assert.deepEqual(interfaceFindings('example.vue', `
    <template>
      <a :href="profile.url" :title="profile.title" :aria-label="uiText('openRecord')">{{ uiText('app') }}</a>
      <p>{{ profile.name }}</p>
      <input placeholder="https://…" />
    </template>`), []);
});
