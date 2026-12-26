// The standalone PDF route unmounts the list layout. Keep anchors only for
// recent history entries in this tab, including the explicit return link.
type NoticePosition = { search: string; focusId: string; top: number };
const positions = new Map<string, NoticePosition>();
const positionLimit = 24;

export function rememberNoticePosition(key: string, search: string, link: HTMLAnchorElement) {
  positions.delete(key);
  positions.set(key, { search, focusId: link.id, top: link.getBoundingClientRect().top });
  if (positions.size > positionLimit) {
    const oldest = positions.keys().next().value;
    if (oldest !== undefined) positions.delete(oldest);
  }
}

export function restoreNoticePosition(key: string, search: string, returnKey?: string) {
  const saved = positions.get(key) ?? (returnKey ? positions.get(returnKey) : undefined);
  const link = saved?.search === search ? document.getElementById(saved.focusId) : null;
  if (saved && link) {
    link.focus({ preventScroll: true });
    window.scrollBy(0, link.getBoundingClientRect().top - saved.top);
  } else {
    window.scrollTo(0, 0);
  }
}
