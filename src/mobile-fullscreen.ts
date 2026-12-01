export type MobileFullscreenMode = 'native-fs' | 'pwa-fullscreen' | 'pwa-standalone' | 'browser';

export interface MobileFullscreenHooks {
  btnFullscreen: HTMLButtonElement;
  btnMobInstall: HTMLButtonElement;
  a2hsTip: HTMLElement;
  onResizeNeeded: () => void;
}

export interface MobileFullscreenController {
  readonly isIphone: boolean;
  isFullscreenSupported(): boolean;
  isFullscreen(): boolean;
  isStandalone(): boolean;
  isPwaFullscreen(): boolean;
  getDisplayMode(): MobileFullscreenMode;
  noteTouchInput(): void;
  toggleFullscreen(): Promise<void>;
  handleInstallAction(): Promise<void>;
  syncAfterResize(): void;
  scheduleOrientationSettle(): void;
  getTelemetry(): {
    displayMode: MobileFullscreenMode;
    fullscreenSupported: boolean;
    fullscreenActive: boolean;
    canInstallPrompt: boolean;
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
  userAgentData?: {
    mobile?: boolean;
  };
  keyboard?: {
    lock?: (keys: string[]) => Promise<void>;
    unlock?: () => void;
  };
};
type InstallPromptEvent = Event & {
  prompt(): Promise<unknown>;
  userChoice: Promise<unknown>;
};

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
  const ua = navigator.userAgent || '';
  const isIphone = /iPhone|iPod/i.test(ua);
  const isIpad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1);
  const isIos = isIphone || isIpad;
  const isMobileOrTabletUa = /Android|iPhone|iPad|iPod|Mobile|Tablet|Silk|Kindle/i.test(ua);
  const isUaMobile = Boolean(mobileNavigator.userAgentData?.mobile);
  const coarsePointerQuery = window.matchMedia?.('(pointer: coarse), (any-pointer: coarse), (hover: none), (any-hover: none)') ?? null;
  const browserFullscreenCapable = Boolean(document.fullscreenEnabled || webkitDoc.webkitFullscreenEnabled);
  const fullscreenDisplayMode = window.matchMedia('(display-mode: fullscreen)');
  const standaloneDisplayMode = window.matchMedia('(display-mode: standalone)');
  let lastWindowDisplayMode: Exclude<MobileFullscreenMode, 'native-fs'> = 'browser';
  let deferredInstallPrompt: InstallPromptEvent | null = null;
  let installPromptPending = false;
  let fullscreenPending = false;
  let touchInputObserved = false;
  const orientationTimers: number[] = [];

  // Disable browser Fullscreen API on any touch/mobile/tablet device (iPad, iPhone,
  // Android, touch laptops/2-in-1s) where steering drags/swipes exit or disrupt fullscreen.
  function hasTouchOrSwipeChrome(): boolean {
    if (touchInputObserved || isIos || isMobileOrTabletUa || isUaMobile) return true;
    if ((navigator.maxTouchPoints || 0) > 0 || 'ontouchstart' in window) return true;
    if (coarsePointerQuery?.matches) return true;
    return false;
  }

  function isFullscreenSupported(): boolean {
    return browserFullscreenCapable && !hasTouchOrSwipeChrome();
  }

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
    const supported = isFullscreenSupported();
    if (!active) lastWindowDisplayMode = getWindowDisplayMode();
    syncToggleButton(hooks.btnFullscreen, active ? 'EXIT FULL' : 'FULL', active);
    hooks.btnFullscreen.classList.toggle('hidden-cap', !active && !supported);
  }

  function noteTouchInput(): void {
    if (touchInputObserved) return;
    touchInputObserved = true;
    syncFullscreenControls();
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
    if (fullscreenPending) return;
    const exiting = isFullscreen();
    if (!exiting && !isFullscreenSupported()) return;
    fullscreenPending = true;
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
    } finally {
      fullscreenPending = false;
    }
    try {
      if (exiting) mobileNavigator.keyboard?.unlock?.();
      else await mobileNavigator.keyboard?.lock?.(['Escape']);
    } catch (_) {}
  }

  function syncInstallControls(): void {
    const standalone = isStandalone();
    const showPrompt = !standalone && Boolean(deferredInstallPrompt);
    const showTip = !standalone && !showPrompt && isIos;
    if (!showTip) hooks.a2hsTip.classList.remove('active');
    hooks.btnMobInstall.classList.toggle('hidden-cap', !showPrompt && !showTip);
    if (showPrompt || showTip) {
      setButtonLabel(hooks.btnMobInstall, showPrompt ? 'INSTALL APP' : 'ADD TO HOME SCREEN');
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
    } else if (isIos) {
      hooks.a2hsTip.classList.toggle('active');
      syncInstallControls();
    }
  }

  function syncAfterResize(): void {
    syncFullscreenControls();
    syncInstallControls();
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
  coarsePointerQuery?.addEventListener?.('change', syncFullscreenControls);
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event as InstallPromptEvent;
    syncInstallControls();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    syncAfterResize();
  });

  syncAfterResize();

  return {
    isIphone,
    isFullscreenSupported,
    isFullscreen,
    isStandalone,
    isPwaFullscreen,
    getDisplayMode,
    noteTouchInput,
    toggleFullscreen,
    handleInstallAction,
    syncAfterResize,
    scheduleOrientationSettle,
    getTelemetry: () => ({
      displayMode: getDisplayMode(),
      fullscreenSupported: isFullscreenSupported(),
      fullscreenActive: isFullscreen(),
      canInstallPrompt: !isStandalone() && Boolean(deferredInstallPrompt),
    }),
  };
}
