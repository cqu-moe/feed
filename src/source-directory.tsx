import { Link } from 'react-router';
import { Alert, AlertDescription, AlertTitle } from '@cqu-moe/ui';
import { CircleAlert, CircleCheck, Clock3, ExternalLink, Pause } from 'lucide-react';
import type { Source } from './api';
import { formatDateTime } from './components';
import { sourceStatus, type SourceStatusTone, type SourceStatus } from './source-status';
import { DirectorySite, DirectoryEntry } from './directory-rows';
import { createSourceCatalog, type CatalogSite } from './source-catalog';

function refreshIntervalLabel(value: number | null | undefined): string {
  if (value === null || value === undefined) return '未知';
  if (value % 86400 === 0) return `${value / 86400} 天`;
  return `${Math.round(value / 60)} 分钟`;
}

function discoveryTimeLabel(value: number | null | undefined): string {
  if (value === null || value === undefined) return '等待调度';
  if (value === 0) return '等待调度';
  return formatDateTime(new Date(value).toISOString());
}

const summaryLabels: Record<SourceStatusTone, string> = {
  'is-error': '异常', 'is-warning': '待检查', 'is-paused': '暂停', 'is-ok': '正常',
};

const statusIcons = { 'is-error': CircleAlert, 'is-warning': Clock3, 'is-paused': Pause, 'is-ok': CircleCheck };
const tones = Object.keys(summaryLabels) as SourceStatusTone[];

function withStatuses(sites: CatalogSite[]) {
  const now = Date.now();
  return sites.map(site => {
    const counts: Partial<Record<SourceStatusTone, number>> = {};
    const columns = site.items.map(item => {
      const status = sourceStatus(item.source, now);
      counts[status.tone] = (counts[status.tone] ?? 0) + 1;
      return { ...item, status };
    });
    return { site, counts, columns };
  });
}

export function SourceDirectory({ sources, admin }: { sources: Source[]; admin: boolean }) {
  const catalog = createSourceCatalog(sources);
  const sites = withStatuses(catalog.sites);
  return <section className="feed-directory" aria-labelledby="source-directory-title">
    <div className="directory-caption"><h2 id="source-directory-title">网站目录</h2><span>{sites.length} 个网站 · {sources.length} 个栏目</span></div>
    {sites.map(({ site, counts, columns }) => <DirectorySite key={site.id} name={site.name} count={`${columns.length} 个栏目`}
      totals={tones.filter(tone => counts[tone]).map(tone =>
        <span className={tone} key={tone}>{summaryLabels[tone]} {counts[tone]}</span>)}>
      {columns.map(({ source, label, status }) => {
        const Icon = statusIcons[status.tone];
        return <DirectoryEntry key={source.id} title={label}
          badge={<span className={`directory-badge ${status.tone}`}><Icon aria-hidden="true" />{status.label}</span>}>
          <ColumnDetails source={source} status={status} admin={admin} />
        </DirectoryEntry>;
      })}
    </DirectorySite>)}
  </section>;
}

function ColumnDetails({ source, status, admin }: { source: Source; status: SourceStatus; admin: boolean }) {
  const scheduled = source.enabled && source.siteEnabled && source.validationState === 'verified';
  const plannedAt = scheduled ? source.scheduledDiscoveryAt : null;
  return <div className="directory-detail">
    {source.error && <Alert variant="destructive"><AlertTitle>最近一次采集失败</AlertTitle><AlertDescription>{source.error}</AlertDescription></Alert>}
    <dl>
      <div><dt>{status.timeLabel}</dt><dd>{formatDateTime(source.lastRunAt)}</dd></div>
      {admin && <div><dt>刷新间隔</dt><dd>{refreshIntervalLabel(source.refreshIntervalSec)}</dd></div>}
      <div><dt>已存档</dt><dd>{source.articleCount} 条</dd></div>
      {plannedAt != null && plannedAt > 0
        ? <div><dt>本轮最早检查</dt><dd>{discoveryTimeLabel(plannedAt)}</dd></div>
        : admin && <div><dt>下次检查</dt><dd>{!source.maintenanceStateKnown ? '未知' : scheduled ? discoveryTimeLabel(source.nextDiscoveryAt) : '未安排'}</dd></div>}
    </dl>
    <div className="directory-links">
      <Link className="feed-plain-link" to={'/?source=' + encodeURIComponent(source.id)}>浏览栏目通知</Link>
      <a className="feed-plain-link" href={source.listUrl ?? source.url} target="_blank" rel="noreferrer">打开原栏目 <ExternalLink aria-hidden="true" /></a>
    </div>
  </div>;
}
