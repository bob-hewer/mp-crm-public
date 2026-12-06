import type { Completion } from '@codemirror/autocomplete';
import { render } from 'vue';
import { icons } from 'virtual:mp-crm-icons/markdown';
import { normalizeIconId } from '@core/ui/icon-id';
import { renderLocalIcon } from '@core/ui/local-icon';

export function commandIcon(option: Completion) {
  const host = document.createElement('span');
  const id = normalizeIconId(option.type);
  const name = Object.hasOwn(icons, id) ? id : 'letter-t';
  render(renderLocalIcon(name, icons[name]!, 16, 1.6), host);
  const svg = host.firstElementChild!.cloneNode(true);
  render(null, host);
  host.append(svg);
  host.className = 'md-command-icon';
  host.setAttribute('aria-hidden', 'true');
  return host;
}
