<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
const uiText = useUiText();
</script>
<template>
  <main class="login-page">
    <a class="login-brand" href="/" :aria-label="uiText('authMPCRMHome', uiText('app'))">{{
      uiText('app')
    }}</a>
    <section class="login-panel" :aria-label="uiText('authSignInToMPCRM', uiText('app'))">
      <div class="login-card"><slot /></div>
    </section>
    <slot name="dialogs" />
  </main>
</template>
