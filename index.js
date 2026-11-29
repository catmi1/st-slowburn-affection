/**
 * Hot-reloadable entry bootstrapper for ✦ 情感慢热状态栏.
 * Loads new core.js + app.js FIRST, and only tears down the old instance after new modules load cleanly.
 */

const baseUrl = new URL('./', import.meta.url);
const pathParts = baseUrl.pathname.split('/').filter(Boolean);
let folderName = 'st-slowburn-affection';
try {
  folderName = decodeURIComponent(pathParts[pathParts.length - 1] || folderName);
} catch (_) {
  folderName = pathParts[pathParts.length - 1] || folderName;
}

let activeCleanup = null;
let reloadBusy = false;

function reloadStylesheet(bust) {
  const links = document.querySelectorAll('link[rel="stylesheet"]');
  const encodedFolder = encodeURIComponent(folderName);
  for (const link of links) {
    const href = link.getAttribute('href') || '';
    if (
      href.includes(`${folderName}/style.css`) ||
      href.includes(`${encodedFolder}/style.css`) ||
      href.endsWith('/st-slowburn-affection/style.css')
    ) {
      const cleanHref = href.split('?')[0];
      link.setAttribute('href', `${cleanHref}?v=${bust}`);
    }
  }
}

async function mountVersion(bust) {
  const suffix = bust ? `?v=${bust}` : '';

  // 1. Pre-load new modules BEFORE tearing down the old instance (safe rollback on error)
  const [coreMod, appMod] = await Promise.all([
    import(new URL(`./core.js${suffix}`, baseUrl).href),
    import(new URL(`./app.js${suffix}`, baseUrl).href),
  ]);

  let manifestVersion = appMod.APP_VERSION || '1.1.0';
  try {
    const resp = await fetch(new URL(`./manifest.json${suffix}`, baseUrl).href, { cache: 'no-store' });
    if (resp.ok) {
      const m = await resp.json();
      if (m?.version) manifestVersion = String(m.version);
    }
  } catch (_) {}

  // 2. Tear down old instance only after new modules succeeded
  if (typeof activeCleanup === 'function') {
    try {
      activeCleanup();
    } catch (err) {
      console.warn('[SlowBurn] cleanup error before hot-reload:', err);
    }
    activeCleanup = null;
  }

  if (bust) {
    reloadStylesheet(bust);
  }

  // 3. Mount new instance
  activeCleanup = appMod.mount({
    core: coreMod,
    folderName,
    baseUrl: baseUrl.href,
    localVersion: manifestVersion,
    hotReload: async () => {
      if (reloadBusy) return false;
      reloadBusy = true;
      try {
        await mountVersion(Date.now());
        return true;
      } finally {
        reloadBusy = false;
      }
    },
  });
}

function boot() {
  mountVersion(0).catch((err) => {
    console.error('[SlowBurn] 初始加载失败:', err);
    window.toastr?.error?.(`加载失败：${err?.message || err}`, '✦ 情感慢热状态栏');
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 250));
} else {
  setTimeout(boot, 250);
}
