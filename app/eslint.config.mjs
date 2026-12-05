import { defineConfig } from 'eslint/config';
import vue from 'eslint-plugin-vue';
import ts from 'typescript-eslint';
import globals from 'globals';

export default defineConfig(
  {
    ignores: [
      'node_modules/**',
      'client/dist/**',
      'server/**',
      'client/.reports/**',
    ],
  },
  ...ts.configs.recommended,
  // Prettier owns formatting. Vue ESLint is kept focused on correctness and
  // framework mistakes so the two tools do not emit duplicate style policy.
  ...vue.configs['flat/essential'],
  {
    files: ['client/**/*.ts', 'client/**/*.vue'],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
      parserOptions: { parser: ts.parser, extraFileExtensions: ['.vue'] },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      'vue/multi-word-component-names': ['error', { ignores: ['App'] }],
      'vue/no-v-html': 'error',
      'no-eval': 'error',
      'no-new-func': 'error',
    },
  },
  {
    files: [
      'client/src/core/{collaboration,layouts,resources}/**/*.vue',
      'client/src/core/records/views/{*Card*,RecordWorkspace,RecordCreate}.vue',
      'client/src/platform/tasks/*Layout.vue',
    ],
    rules: {
      'vue/no-restricted-syntax': ['error',
        { selector: 'VElement[name="summary"]', message: 'Use RecordSectionSummary for record card sections.' },
        { selector: 'VElement[name="button"] > VStartTag > VAttribute[key.argument.name="aria-expanded"]', message: 'Use RecordSectionSummary with the expanded prop for a record card section.' },
      ],
    },
  },
);
