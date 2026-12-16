import { formatTimeShort, formatTokens } from './utils/format';
import { ApiError, formatApiError } from './api/http';
import { mediaApi } from './api/media-api';
import { operatorApi } from './api/operator-api';
import { portalApi } from './api/portal-api';
import { phase1UxApi } from './api/phase1-ux-api';
import { magpiePluginsApi } from './api/magpie-plugins-api';

export { formatTimeShort, formatTokens, ApiError, formatApiError };
export * from './api/types';
export * from './api/v014-types';
export * from './api/v015-types';
export * from './api/v016-types';
export * from './api/v017-types';
export * from './api/detector-types';
export * from './api/phase1-ux-api';
export * from './api/magpie-plugins-api';
export * from './api/media-api';

export const api = {
  ...operatorApi,
  ...portalApi,
  ...phase1UxApi,
  ...magpiePluginsApi,
  ...mediaApi,
};
