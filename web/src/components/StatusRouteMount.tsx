import { Suspense, lazy, type ComponentType } from 'react';
import { navigateToPath } from '../utils/router';

const DefaultStatusPage = lazy(() =>
  import('../pages/StatusPage').then((m) => ({
    default: m.StatusPage,
  })),
);

export interface StatusPageSlotProps {
  onNavigateConsole: () => void;
}

/**
 * Integration hook for B3's `StatusPage`:
 * Renders the full public status page by default, while allowing tests or
 * host shells to override via `registerStatusPageComponent(CustomStatusPage)`.
 */
let registeredStatusPage: ComponentType<StatusPageSlotProps> | null = null;

export function registerStatusPageComponent(
  component: ComponentType<StatusPageSlotProps> | null,
): void {
  registeredStatusPage = component;
}

function StatusFallback() {
  return (
    <div className="status-slot-shell">
      <div className="status-slot-card">
        <div className="pill pill-success" style={{ marginBottom: 10 }}>
          <span className="pill-dot" />
          正在载入实时服务状态
        </div>
        <h1 className="status-slot-title">Flash Studio 实时服务状态</h1>
      </div>
    </div>
  );
}

export function StatusRouteMount() {
  const onNavigateConsole = () => navigateToPath('/app/overview');

  if (registeredStatusPage) {
    const CustomStatusPage = registeredStatusPage;
    return <CustomStatusPage onNavigateConsole={onNavigateConsole} />;
  }

  return (
    <Suspense fallback={<StatusFallback />}>
      <DefaultStatusPage />
    </Suspense>
  );
}
