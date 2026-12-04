import { readonly, ref } from 'vue';

export type ThemeMode = 'dark' | 'light';

interface ViewTransitionLike {
  ready: Promise<void>;
  finished: Promise<void>;
}

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => ViewTransitionLike;
};

const STORAGE_KEY = 'agentforge.theme';
const RIPPLE_DURATION_MS = 680;

function readInitialTheme(): ThemeMode {
  try {
    const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') {
      return saved;
    }
  } catch {
    // 无痕或测试环境不可读写 localStorage 时安全退回默认深色
  }
  return 'dark';
}

const currentTheme = ref<ThemeMode>(readInitialTheme());

export function applyThemeToDom(mode: ThemeMode): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.setAttribute('data-theme', mode);
    document.documentElement.classList.toggle('dark', mode === 'dark');
  }
}

export function setTheme(mode: ThemeMode): void {
  currentTheme.value = mode;
  applyThemeToDom(mode);
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, mode);
  } catch {
    // ignore storage quota errors
  }
}

function resolveRippleOrigin(event?: MouseEvent): { x: number; y: number } {
  if (event) {
    const target = event.currentTarget as HTMLElement | null;
    if (target && typeof target.getBoundingClientRect === 'function') {
      const rect = target.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return {
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
        };
      }
    }
    if (event.clientX > 0 || event.clientY > 0) {
      return { x: Math.round(event.clientX), y: Math.round(event.clientY) };
    }
  }
  const w = typeof window !== 'undefined' ? window.innerWidth : 1280;
  return { x: Math.max(24, w - 72), y: 24 };
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function spawnWaterRippleRing(x: number, y: number, endRadius: number, nextMode: ThemeMode): void {
  if (typeof document === 'undefined' || !document.body) return;
  const ring = document.createElement('span');
  ring.className = `af-theme-ripple af-theme-ripple--${nextMode}`;
  const diameter = Math.ceil(endRadius * 2);
  ring.style.left = `${x}px`;
  ring.style.top = `${y}px`;
  ring.style.width = `${diameter}px`;
  ring.style.height = `${diameter}px`;
  document.body.appendChild(ring);
  const cleanup = () => {
    ring.remove();
  };
  ring.addEventListener('animationend', cleanup, { once: true });
  setTimeout(cleanup, RIPPLE_DURATION_MS + 140);
}

export function toggleTheme(event?: MouseEvent): ThemeMode {
  const next: ThemeMode = currentTheme.value === 'dark' ? 'light' : 'dark';
  const doc = typeof document !== 'undefined' ? (document as DocumentWithViewTransition) : null;

  // 支持 View Transitions API 且允许动效时，从点击按钮处向外展开水波纹圆形遮罩
  if (
    event &&
    doc &&
    typeof doc.startViewTransition === 'function' &&
    typeof doc.documentElement?.animate === 'function' &&
    !prefersReducedMotion()
  ) {
    const { x, y } = resolveRippleOrigin(event);
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const endRadius = Math.hypot(Math.max(x, vw - x), Math.max(y, vh - y));

    const transition = doc.startViewTransition(() => {
      setTheme(next);
    });

    void transition.ready
      .then(() => {
        spawnWaterRippleRing(x, y, endRadius, next);
        doc.documentElement.animate(
          {
            clipPath: [
              `circle(0px at ${x}px ${y}px)`,
              `circle(${endRadius}px at ${x}px ${y}px)`,
            ],
          },
          {
            duration: RIPPLE_DURATION_MS,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            pseudoElement: '::view-transition-new(root)',
          },
        );
      })
      .catch(() => {
        // 动画被中断时主题状态已安全落地
      });

    return next;
  }

  // 不支持 View Transitions 时使用柔和淡变降级，避免生硬闪烁
  if (event && doc?.documentElement && !prefersReducedMotion()) {
    doc.documentElement.classList.add('af-theme-fading');
    setTheme(next);
    setTimeout(() => {
      doc.documentElement.classList.remove('af-theme-fading');
    }, 360);
    return next;
  }

  setTheme(next);
  return next;
}

export function useTheme() {
  applyThemeToDom(currentTheme.value);
  return {
    theme: readonly(currentTheme),
    setTheme,
    toggleTheme,
  };
}
