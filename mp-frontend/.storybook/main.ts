import type { StorybookConfig } from '@storybook/react-vite'

const config: StorybookConfig = {
  framework: '@storybook/react-vite',
  // Highlight scans every element for scroll containers on each virtual row or slot change.
  features: { highlight: false },
  stories: ['../src/**/*.stories.tsx'],
}

export default config
