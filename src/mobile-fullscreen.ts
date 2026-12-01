export type MobileFullscreenMode = 'native-fs' | 'pwa-fullscreen' | 'pwa-standalone' | 'browser';

export interface MobileFullscreenHooks {
  cabinetWrap: HTMLElement;
  btnFullscreen: HTMLButtonElement;
  btnMobFullscreen: HTMLButtonElement;
  btnMobInstall: HTMLButtonElement;
  btnMobFlush: HTMLButtonElement;
  a2hsTip: HTMLElement;
  iosBarHint: HTMLElement;
  iosBarDismiss: HTMLButtonElement;
  iosBarSpacer: HTMLElement;
  getLayoutMode: () => 'desktop' | 'tablet' | 'portrait' | 'landscape';
  isGameIdle: () => boolean;
  onResizeNeeded: () => void;
}

export interface MobileFullscreenController {
  readonly fullscreenSupported: boolean;
  readonly isIphone: boolean;
  isFullscreen(): boolean;
  isStandalone(): boolean;
  isPwaFullscreen(): boolean;
  isFlushMode(): boolean;
  getDisplayMode(): MobileFullscreenMode;
  toggleFullscreen(): Promise<void>;
  toggleFlushMode(): void;
  handleInstallAction(): Promise<void>;
  syncAfterResize(): void;
  syncGameState(isIdle: boolean): void;
  scheduleOrientationSettle(): void;
  getTelemetry(): {
    displayMode: MobileFullscreenMode;
    fullscreenSupported: boolean;
    fullscreenActive: boolean;
    flushMode: boolean;
    canInstallPrompt: boolean;
    iosBarUnlocked: boolean;
  };
}

type WebkitDocument = Document & {
  webkitFullscreenEnabled?: boolean;
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void>;
};
type WebkitElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void>;
};
type MobileNavigator = Navigator & {
  standalone?: boolean;
  keyboard?: {
    lock?: (keys: string[]) => Promise<void>;
    unlock?: () => void;
  };
};
type InstallPromptEvent = Event & {
  prompt(): Promise<unknown>;
  userChoice: Promise<unknown>;
};

const FLUSH_STORAGE_KEY = 'tt_mobile_flush';

function setButtonLabel(button: HTMLButtonElement, label: string): void {
  const markup = `<span class="dot" aria-hidden="true"></span>${label}`;
  if (button.innerHTML !== markup) button.innerHTML = markup;
}

function syncToggleButton(button: HTMLButtonElement, label: string, on: boolean): void {
  setButtonLabel(button, label);
  button.classList.toggle('off', !on);
  button.setAttribute('aria-pressed', String(on));
}

export function createMobileFullscreenController(hooks: MobileFullscreenHooks): MobileFullscreenController {
  const webkitDoc = document as WebkitDocument;
  const webkitRoot = document.documentElement as WebkitElement;
  const mobileNavigator = navigator as MobileNavigator;
  const isIphone = /iPhone|iPod/i.test(navigator.userAgent);
  const fullscreenSupported = Boolean(document.fullscreenEnabled || webkitDoc.webkitFullscreenEnabled) && !isIphone;
  const fullscreenDisplayMode = window.matchMedia('(display-mode: fullscreen)');
  const standaloneDisplayMode = window.matchMedia('(display-mode: standalone)');
  let lastWindowDisplayMode: Exclude<MobileFullscreenMode, 'native-fs'> = 'browser';
  let deferredInstallPrompt: InstallPromptEvent | null = null;
  let installPromptPending = false;
  let flushMode = false;
  let iosBarDismissed = false;
  let iosBarUnlocked = false;
  const orientationTimers: number[] = [];

  try {
    flushMode = localStorage.getItem(FLUSH_STORAGE_KEY) === '1';
  } catch (_) {}

  function isFullscreen(): boolean {
    return Boolean(document.fullscreenElement || webkitDoc.webkitFullscreenElement);
  }

  function getWindowDisplayMode(): Exclude<MobileFullscreenMode, 'native-fs'> {
    // Native fullscreen also matches the fullscreen display-mode query.
    if (isFullscreen()) return lastWindowDisplayMode;
    if (fullscreenDisplayMode.matches) return 'pwa-fullscreen';
    if (standaloneDisplayMode.matches || mobileNavigator.standalone) return 'pwa-standalone';
    return 'browser';
  }

  function isPwaFullscreen(): boolean {
    return getWindowDisplayMode() === 'pwa-fullscreen';
  }

  function isStandalone(): boolean {
    return getWindowDisplayMode() !== 'browser';
  }

  function getDisplayMode(): MobileFullscreenMode {
    return isFullscreen() ? 'native-fs' : getWindowDisplayMode();
  }

  function syncFullscreenControls(): void {
    const active = isFullscreen();
    if (!active) lastWindowDisplayMode = getWindowDisplayMode();
    syncToggleButton(hooks.btnFullscreen, active ? 'EXIT FULL' : 'FULL', active);
    syncToggleButton(hooks.btnMobFullscreen, active ? 'EXIT FULLSCREEN' : 'FULLSCREEN', active);
    hooks.btnFullscreen.classList.toggle('hidden-cap', !fullscreenSupported);
    hooks.btnMobFullscreen.classList.toggle('hidden-cap', !fullscreenSupported || isPwaFullscreen());
  }

  async function requestFullscreen(): Promise<void> {
    if (webkitRoot.requestFullscreen) {
      try {
        await webkitRoot.requestFullscreen({ navigationUI: 'hide' });
        return;
      } catch (_) {}
      try {
        await webkitRoot.requestFullscreen();
        return;
      } catch (error) {
        if (!webkitRoot.webkitRequestFullscreen) throw error;
      }
    }
    await webkitRoot.webkitRequestFullscreen?.();
  }

  async function toggleFullscreen(): Promise<void> {
    if (!fullscreenSupported) return;
    const exiting = isFullscreen();
    try {
      if (exiting) {
        const exit = document.fullscreenElement
          ? document.exitFullscreen || webkitDoc.webkitExitFullscreen
          : webkitDoc.webkitExitFullscreen || document.exitFullscreen;
        if (exit) await exit.call(document);
      } else {
        lastWindowDisplayMode = getWindowDisplayMode();
        await requestFullscreen();
      }
    } catch (_) {
      return;
    }
    try {
      if (exiting) mobileNavigator.keyboard?.unlock?.();
      else await mobileNavigator.keyboard?.lock?.(['Escape']);
    } catch (_) {}
  }

  function syncInstallControls(): void {
    const standalone = isStandalone();
    const showPrompt = !standalone && Boolean(deferredInstallPrompt);
    const showTip = !standalone && !showPrompt && isIphone;
    if (!showTip) hooks.a2hsTip.classList.remove('active');
    hooks.btnMobInstall.classList.toggle('hidden-cap', !showPrompt && !showTip);
    if (showPrompt || showTip) {
      setButtonLabel(hooks.btnMobInstall, showPrompt ? 'INSTALL APP' : 'FULLSCREEN (PWA)');
      hooks.btnMobInstall.classList.toggle('off', showTip && !hooks.a2hsTip.classList.contains('active'));
    }
  }

  async function handleInstallAction(): Promise<void> {
    if (isStandalone() || installPromptPending) return;
    const prompt = deferredInstallPrompt;
    if (prompt) {
      installPromptPending = true;
      try {
        await prompt.prompt();
        await prompt.userChoice;
      } catch (_) {
      } finally {
        installPromptPending = false;
        if (deferredInstallPrompt === prompt) deferredInstallPrompt = null;
        syncInstallControls();
      }
    } else if (isIphone) {
      hooks.a2hsTip.classList.toggle('active');
      syncInstallControls();
    }
  }

  function syncFlushMode(): void {
    hooks.cabinetWrap.dataset.flush = flushMode ? '1' : '0';
    syncToggleButton(hooks.btnMobFlush, flushMode ? 'FLUSH: ON' : 'FLUSH: OFF', flushMode);
  }

  function toggleFlushMode(): void {
    flushMode = !flushMode;
    try {
      localStorage.setItem(FLUSH_STORAGE_KEY, flushMode ? '1' : '0');
    } catch (_) {}
    syncFlushMode();
    hooks.onResizeNeeded();
  }

  function setIosBarUnlocked(unlocked: boolean): void {
    if (unlocked === iosBarUnlocked) return;
    iosBarUnlocked = unlocked;
    webkitRoot.classList.toggle('ios-bar-unlock', unlocked);
    hooks.iosBarHint.classList.toggle('active', unlocked);
    hooks.iosBarSpacer.classList.toggle('active', unlocked);
    hooks.onResizeNeeded();
  }

  function syncIosBar(): void {
    if (!isIphone || isStandalone() || hooks.getLayoutMode() !== 'landscape' || iosBarDismissed || !hooks.isGameIdle()) {
      setIosBarUnlocked(false);
      return;
    }
    const vv = window.visualViewport;
    const screenShort = Math.min(window.screen.width || 0, window.screen.height || 0);
    const barsExpanded = Boolean(vv && screenShort > 0 && (vv.height + vv.offsetTop) < (screenShort - 24));
    setIosBarUnlocked(barsExpanded);
  }

  function syncGameState(isIdle: boolean): void {
    if (isIdle) syncIosBar();
    else setIosBarUnlocked(false);
  }

  function syncAfterResize(): void {
    syncFullscreenControls();
    syncInstallControls();
    syncIosBar();
  }

  function scheduleOrientationSettle(): void {
    for (const timer of orientationTimers) window.clearTimeout(timer);
    hooks.onResizeNeeded();
    let settledWidth = window.innerWidth;
    let settledHeight = window.innerHeight;
    orientationTimers.length = 0;
    orientationTimers.push(
      window.setTimeout(() => hooks.onResizeNeeded(), 180),
      window.setTimeout(() => {
        settledWidth = window.innerWidth;
        settledHeight = window.innerHeight;
        hooks.onResizeNeeded();
      }, 480),
      window.setTimeout(() => {
        if (window.innerWidth !== settledWidth || window.innerHeight !== settledHeight) hooks.onResizeNeeded();
      }, 720),
    );
  }

  function onFullscreenChange(): void {
    if (!isFullscreen()) {
      try {
        mobileNavigator.keyboard?.unlock?.();
      } catch (_) {}
    }
    syncAfterResize();
    hooks.onResizeNeeded();
  }

  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event as InstallPromptEvent;
    syncInstallControls();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    syncAfterResize();
  });
  if (isIphone && !isStandalone()) {
    window.visualViewport?.addEventListener('resize', syncIosBar, { passive: true });
    window.visualViewport?.addEventListener('scroll', syncIosBar, { passive: true });
    window.addEventListener('scroll', syncIosBar, { passive: true });
  }
  hooks.iosBarDismiss.addEventListener('click', () => {
    iosBarDismissed = true;
    setIosBarUnlocked(false);
  });

  syncFlushMode();
  syncAfterResize();

  return {
    fullscreenSupported,
    isIphone,
    isFullscreen,
    isStandalone,
    isPwaFullscreen,
    isFlushMode: () => flushMode,
    getDisplayMode,
    toggleFullscreen,
    toggleFlushMode,
    handleInstallAction,
    syncAfterResize,
    syncGameState,
    scheduleOrientationSettle,
    getTelemetry: () => ({
      displayMode: getDisplayMode(),
      fullscreenSupported,
      fullscreenActive: isFullscreen(),
      flushMode,
      canInstallPrompt: !isStandalone() && Boolean(deferredInstallPrompt),
      iosBarUnlocked,
    }),
  };
}
