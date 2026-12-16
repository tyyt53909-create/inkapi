import { describe, expect, it } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import { LoginView } from '../web/src/components/LoginView';
import { OperatorSupportDock } from '../web/src/components/support/SupportChatWidget';

describe('Support chat UI smoke', () => {
  it('renders the help entry on the login card and the operator dock trigger', () => {
    const loginHtml = renderToStaticMarkup(
      <LoginView
        auth={{
          passwordConfigured: true,
          isLoopback: false,
          registrationMode: 'open',
        }}
      />,
    );
    expect(loginHtml).toContain('遇到困难？');

    const dockHtml = renderToStaticMarkup(<OperatorSupportDock />);
    expect(dockHtml).toContain('客服会话');
  });
});
