import { createElement } from 'react';
import { PageState } from '@cqu-moe/ui';

export function LoadingFeed() {
  return createElement(PageState, {
    state: 'loading', title: '正在打开 CQU Feed', description: '正在确认登录状态。',
  });
}
