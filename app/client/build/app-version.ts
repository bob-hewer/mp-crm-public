/** Format the client label from the version prepared for the whole application. */
export function displayVersion(version: string, options: { development: boolean }): string {
  const release = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.[1-9]\d*)?$/;
  if (!release.test(version)) throw new Error('Invalid application version');
  return `v${version}${options.development ? '-dev' : ''}`;
}
