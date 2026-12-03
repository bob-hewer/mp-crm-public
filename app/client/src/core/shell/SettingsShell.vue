<template>
  <div class="settings-shell">
    <div id="settings-content" class="min-w-0"><slot /></div>
  </div>
</template>

<style scoped>
.settings-shell {
  min-width: 0;
}
.settings-shell:has(#settings-content > .object-list-page),
#settings-content:has(> .object-list-page) {
  height: 100%;
  min-height: 0;
}
</style>
