import path from 'node:path';

export function boundaryViolation(from, to) {
  const normalize = value => value.split(path.sep).join('/');
  from = normalize(from);
  to = normalize(to);

  const sourcePlatform = from.match(/^client\/src\/platform\/([^/]+)\//u)?.[1];
  const targetPlatform = to.match(/^client\/src\/platform\/([^/]+)\//u)?.[1];
  const sourceModule = from.match(/^modules\/([^/]+)\/client\//u)?.[1];
  const targetModule = to.match(/^modules\/([^/]+)\/client\//u)?.[1];

  if (to.startsWith('server/') || /(^|\/)server\//u.test(to))
    return 'Client cannot import a server implementation';
  if (from.startsWith('client/src/core/') && (targetPlatform || targetModule))
    return 'Generic core cannot import platform or domain implementations';
  if (sourcePlatform && targetPlatform && sourcePlatform !== targetPlatform)
    return 'Platform areas must communicate through core contracts or bootstrap';
  if (sourcePlatform && targetModule)
    return 'Platform code cannot depend on an optional/domain module implementation';
  if (sourceModule && targetPlatform)
    return 'Domain modules cannot depend on platform implementations';
  if (targetModule && sourceModule !== targetModule && !/^modules\/[^/]+\/client\/public\.ts$/u.test(to))
    return 'Cross-module imports must use the public contract';
  return null;
}
