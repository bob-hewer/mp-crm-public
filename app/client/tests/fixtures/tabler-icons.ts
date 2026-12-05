import { addCollection } from '@iconify/vue';
import tablerIcons from '@iconify-json/tabler/icons.json';

// Component tests use locally installed icons, not the public Iconify API.
if (!addCollection(tablerIcons)) {
  throw new Error('Unable to register the local Tabler icon collection');
}
