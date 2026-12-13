import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'
import { Home } from './Home'
import { initialThemes, themeVariables } from './ui/order-theme'

const meta = {
  title: 'Workspace/Home',
  component: Home,
  args: {
    dark: false,
    profile: { name: 'Alex Doe', login: 'alex@example.org' },
    profileFailed: false,
    retryProfile: fn(),
    signOut: fn(),
    signingOut: false,
    signOutFailed: false,
  },
  render: props => (
    <div style={themeVariables(initialThemes[props.dark ? 'dark' : 'light'], props.dark)}>
      <Home {...props} />
    </div>
  ),
} satisfies Meta<typeof Home>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
export const Loading: Story = { args: { profile: undefined } }
export const ProfileFailed: Story = { args: { profile: undefined, profileFailed: true } }
export const SignOutFailed: Story = { args: { signOutFailed: true } }
