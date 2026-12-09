<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
defineProps<{ panelLabel?: string }>();
const uiText = useUiText();
</script>
<template>
  <main class="login-page">
    <a class="login-brand" href="/" :aria-label="uiText('authMPCRMHome', uiText('app'))">{{
      uiText('app')
    }}</a>
    <section
      class="login-panel"
      :aria-label="panelLabel ?? uiText('authSignInToMPCRM', uiText('app'))"
    >
      <div class="login-card"><slot /></div>
    </section>
    <slot name="dialogs" />
  </main>
</template>
