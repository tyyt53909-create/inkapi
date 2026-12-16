import { adminZhCN } from './namespaces/admin.zh-CN';
import { commerceZhCN } from './namespaces/commerce.zh-CN';
import { coreZhCN } from './namespaces/core.zh-CN';
import { workspaceZhCN } from './namespaces/workspace.zh-CN';

export const zhCN = {
  ...coreZhCN,
  ...commerceZhCN,
  ...workspaceZhCN,
  ...adminZhCN,
} as const;
