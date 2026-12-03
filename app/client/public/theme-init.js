(() => {
  const key = 'mp-crm-theme=';
  const cookie = document.cookie.split('; ').find((item) => item.startsWith(key));
  const mode = cookie?.slice(key.length);
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const apply = () => {
    const dark = mode === 'dark' || (mode !== 'light' && media.matches);
    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  };
  apply();
  if (mode !== 'light' && mode !== 'dark') media.addEventListener('change', apply);
})();
