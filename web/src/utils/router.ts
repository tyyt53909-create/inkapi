import { useCallback, useEffect, useState } from 'react';

export type OperatorNavTab =
  | 'overview'
  | 'channels'
  | 'keys'
  | 'logs'
  | 'verification'
  | 'accounts';

export type UserWorkspaceNavTab =
  | 'overview'
  | 'models'
  | 'keys'
  | 'logs'
  | 'billing'
  | 'orgs'
  | 'settings';

export type MerchantWorkspaceNavTab =
  | 'overview'
  | 'channels'
  | 'resale'
  | 'quality';

export type AppRoute =
  | { area: 'quota' }
  | { area: 'status' }
  | { area: 'pricing' }
  | { area: 'operator'; tab: OperatorNavTab; fromRoot?: boolean }
  | { area: 'user'; tab: UserWorkspaceNavTab }
  | { area: 'merchant'; tab: MerchantWorkspaceNavTab };

const ROUTE_CHANGE_EVENT = 'flash-studio:route-change';

const OPERATOR_TABS = new Set<OperatorNavTab>([
  'overview',
  'channels',
  'keys',
  'logs',
  'verification',
  'accounts',
]);

const USER_TABS = new Set<UserWorkspaceNavTab>([
  'overview',
  'models',
  'keys',
  'logs',
  'billing',
  'orgs',
  'settings',
]);

const MERCHANT_TABS = new Set<MerchantWorkspaceNavTab>([
  'overview',
  'channels',
  'resale',
  'quality',
]);

export function normalizePathname(raw?: string): string {
  const input =
    raw ??
    (typeof window !== 'undefined' && window.location
      ? window.location.pathname
      : '/app/overview');
  const withoutQuery = input.split(/[?#]/)[0] || '/';
  const collapsed = withoutQuery.replace(/\/{2,}/g, '/');
  if (collapsed.length > 1 && collapsed.endsWith('/')) {
    return collapsed.slice(0, -1);
  }
  return collapsed || '/';
}

export function parseRoute(rawPathname?: string): AppRoute {
  const pathname = normalizePathname(rawPathname);

  if (pathname === '/quota') {
    return { area: 'quota' };
  }
  if (pathname === '/status' || pathname.startsWith('/status/')) {
    return { area: 'status' };
  }
  if (pathname === '/pricing' || pathname.startsWith('/pricing/')) {
    return { area: 'pricing' };
  }
  if (pathname === '/' || pathname === '/app') {
    return { area: 'operator', tab: 'overview', fromRoot: pathname === '/' };
  }

  const segments = pathname.split('/').filter(Boolean);
  if (segments[0] === 'app') {
    const second = segments[1];
    const third = segments[2];

    if (second === 'user') {
      const candidate = (third ?? 'overview') as UserWorkspaceNavTab;
      return {
        area: 'user',
        tab: USER_TABS.has(candidate) ? candidate : 'overview',
      };
    }

    if (second === 'merchant') {
      const candidate = (third ?? 'overview') as MerchantWorkspaceNavTab;
      return {
        area: 'merchant',
        tab: MERCHANT_TABS.has(candidate) ? candidate : 'overview',
      };
    }

    const opCandidate = (second ?? 'overview') as OperatorNavTab;
    return {
      area: 'operator',
      tab: OPERATOR_TABS.has(opCandidate) ? opCandidate : 'overview',
    };
  }

  // Fallback for unknown SPA paths: land safely in console overview
  return { area: 'operator', tab: 'overview', fromRoot: true };
}

export function buildRoutePath(route: AppRoute): string {
  switch (route.area) {
    case 'quota':
      return '/quota';
    case 'status':
      return '/status';
    case 'pricing':
      return '/pricing';
    case 'user':
      return `/app/user/${route.tab}`;
    case 'merchant':
      return `/app/merchant/${route.tab}`;
    case 'operator':
    default:
      return `/app/${route.tab}`;
  }
}

export function navigateToPath(
  path: string,
  options?: { replace?: boolean },
): void {
  if (typeof window === 'undefined' || !window.history) return;
  const target = normalizePathname(path);
  const current = normalizePathname(window.location.pathname);
  if (target !== current) {
    try {
      if (options?.replace) {
        window.history.replaceState(null, '', target);
      } else {
        window.history.pushState(null, '', target);
      }
    } catch {
      // Ignore History API errors in restricted frames
    }
  }
  window.dispatchEvent(
    new CustomEvent(ROUTE_CHANGE_EVENT, {
      detail: { pathname: target, route: parseRoute(target) },
    }),
  );
}

export function navigateToRoute(
  route: AppRoute,
  options?: { replace?: boolean },
): void {
  navigateToPath(buildRoutePath(route), options);
}

export function subscribeRoute(
  listener: (route: AppRoute, pathname: string) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};

  const emitFromLocation = () => {
    const pathname = normalizePathname(window.location.pathname);
    listener(parseRoute(pathname), pathname);
  };

  const onCustom = (event: Event) => {
    const detail = (
      event as CustomEvent<{ pathname?: string; route?: AppRoute }>
    ).detail;
    if (detail?.route && detail?.pathname) {
      listener(detail.route, detail.pathname);
      return;
    }
    emitFromLocation();
  };

  window.addEventListener('popstate', emitFromLocation);
  window.addEventListener(ROUTE_CHANGE_EVENT, onCustom);
  return () => {
    window.removeEventListener('popstate', emitFromLocation);
    window.removeEventListener(ROUTE_CHANGE_EVENT, onCustom);
  };
}

export function useAppRoute() {
  const [state, setState] = useState<{ route: AppRoute; pathname: string }>(
    () => {
      const pathname = normalizePathname();
      return { route: parseRoute(pathname), pathname };
    },
  );

  useEffect(() => {
    return subscribeRoute((route, pathname) => {
      setState({ route, pathname });
    });
  }, []);

  const navigate = useCallback(
    (path: string, options?: { replace?: boolean }) => {
      navigateToPath(path, options);
    },
    [],
  );

  const navigateRoute = useCallback(
    (route: AppRoute, options?: { replace?: boolean }) => {
      navigateToRoute(route, options);
    },
    [],
  );

  return {
    route: state.route,
    pathname: state.pathname,
    navigate,
    navigateRoute,
  };
}
