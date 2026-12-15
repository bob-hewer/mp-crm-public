import {
  IconAddressBook, IconBookmark, IconBox, IconBriefcase2, IconBuilding, IconCalendarEvent,
  IconChartBar, IconClipboard, IconClock, IconFile, IconFolderOpen, IconHeart, IconHome,
  IconListCheck, IconMail, IconNotes, IconPhone, IconShoppingCart, IconStar, IconTable,
  IconTag, IconTruck, IconUser, IconUsers, IconWallet, type Icon,
} from '@tabler/icons-react'

// Keep configuration keys independent of the icon components shipped by the UI.
export const objectIcons: ReadonlyMap<string, Icon> = new Map([
  ['briefcase', IconBriefcase2], ['users', IconUsers], ['building', IconBuilding], ['folder', IconFolderOpen],
  ['list-check', IconListCheck], ['calendar', IconCalendarEvent], ['table', IconTable], ['star', IconStar],
  ['user', IconUser], ['tag', IconTag], ['box', IconBox], ['bookmark', IconBookmark],
  ['clipboard', IconClipboard], ['file', IconFile], ['home', IconHome], ['chart-bar', IconChartBar],
  ['shopping-cart', IconShoppingCart], ['wallet', IconWallet], ['truck', IconTruck],
  ['address-book', IconAddressBook], ['phone', IconPhone], ['mail', IconMail], ['heart', IconHeart],
  ['clock', IconClock], ['notes', IconNotes],
])
