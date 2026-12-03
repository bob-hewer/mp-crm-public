import { createHash } from 'node:crypto';
import { parseVersion } from './version.mjs';

export const deploymentName = (version) => {
  parseVersion(version);
  return `mp-crm-${version}-deployment.tar.gz`;
};
export const sha256 = (content) =>
  `sha256:${createHash('sha256').update(content).digest('hex')}`;
