import { expect, it } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import { SingleMerchantContext } from '../web/src/single-merchant';
import { AccountsPage } from '../web/src/pages/AccountsPage';
import { VerificationPage } from '../web/src/pages/VerificationPage';
import { UserWorkspace } from '../web/src/components/UserWorkspace';
import { OperatorPaymentsTab } from '../web/src/components/payments/OperatorPaymentsTab';

const noop = () => {};
const props = {
  credits: { unitName: '积分', perCny: 100 },
  featureFlags: { merchantSelfService: true, publicMarket: true, multiHopResale: true, fraudArbitration3x: true },
  onToast: noop,
};

it('ignores a legacy merchant tab and hides market tools while retaining payments and probes', () => {
  const html = renderToStaticMarkup(
    <SingleMerchantContext.Provider value={true}>
      <AccountsPage {...props} members={[]} initialSubTab="merchants" onReloadMembers={noop} onMerchantsChanged={noop} />
      <VerificationPage {...props} channels={[]} />
      <OperatorPaymentsTab />
    </SingleMerchantContext.Provider>,
  );
  expect(html).toContain('收款通道配置');
  expect(html).toContain('抽检');
  expect(html).not.toMatch(/开通商家|商家排行榜|商家提现|市场信誉公示|待仲裁客诉/);
});

it('keeps the buyer workspace and recharge entry for a historic merchant owner', () => {
  const html = renderToStaticMarkup(
    <SingleMerchantContext.Provider value={true}>
      <UserWorkspace {...props} user={{
        id: 'u1', username: 'user', displayName: 'User', role: 'user', status: 'active',
        walletMemberId: 'wallet', merchantIds: ['old'],
      }} merchantOnboarding="open" onOpenMerchantWorkspace={noop}
      onLogout={async () => {}} onPasswordChanged={noop} />
    </SingleMerchantContext.Provider>,
  );
  expect(html).toContain('兑换充值码');
  expect(html).not.toMatch(/商家工作台|成为算力供给商家/);
});
