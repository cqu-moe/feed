import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input, Label,
  Tabs, TabsContent, TabsList, TabsTrigger,
} from '@cqu-moe/ui';
import { CalendarDays, ChevronDown, ChevronRight, ListFilter, X } from 'lucide-react';
import type { Source } from './api';

export type Filters = { site: string; sources: string[]; from: string; to: string };
export const emptyFilters: Filters = { site: '', sources: [], from: '', to: '' };
type Site = { id: string; name: string; items: Source[] };

function groupSources(sources: Source[]) {
  const groups = new Map<string, Site>();
  for (const item of sources) {
    const site = groups.get(item.siteId) ?? {
      id: item.siteId,
      name: item.siteName || (URL.canParse(item.url) ? new URL(item.url).hostname : '未命名站点'),
      items: [],
    };
    site.items.push(item);
    groups.set(site.id, site);
  }
  return [...groups.values()];
}

function columnName(source: Source, site: Site) {
  const prefix = site.name + ' · ';
  return source.name.startsWith(prefix) ? source.name.slice(prefix.length) : source.name;
}

function selectedIds(filters: Filters, sites: Site[]) {
  if (filters.sources.length) return filters.sources;
  return sites.find(site => site.id === filters.site)?.items.map(item => item.id) ?? [];
}

function selection(ids: string[], sites: Site[]): Pick<Filters, 'site' | 'sources'> {
  if (!ids.length) return { site: '', sources: [] };
  const group = sites.find(site => ids.every(id => site.items.some(item => item.id === id)));
  if (group && group.items.length === ids.length) return { site: group.id, sources: [] };
  return { site: group?.id ?? '', sources: ids };
}

function rangeLabel({ from, to }: Filters) {
  if (from && to) return from === to ? from : `${from} 至 ${to}`;
  if (from) return `${from} 起`;
  return to ? `截至 ${to}` : '';
}

const campusDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });

function recentDays(days: number) {
  const now = Date.now();
  return { from: campusDay.format(now - (days - 1) * 86_400_000), to: campusDay.format(now) };
}

function matchingPreset(filters: Filters) {
  return [1, 7, 30].find(days => {
    const preset = recentDays(days);
    return filters.from === preset.from && filters.to === preset.to;
  });
}

function SourceTree({ sites, selected, onChange }: {
  sites: Site[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const [term, setTerm] = useState('');
  const [expanded, setExpanded] = useState(() => new Set(sites
    .filter(site => sites.length === 1 || site.items.some(item => selected.includes(item.id)))
    .map(site => site.id)));
  const query = term.trim().toLowerCase();
  const visible = sites.flatMap(site => {
    const matches = site.name.toLowerCase().includes(query)
      ? site.items : site.items.filter(item => item.name.toLowerCase().includes(query));
    return matches.length ? [{ site, matches }] : [];
  });
  const checked = new Set(selected);
  function toggle(items: Source[], add: boolean) {
    const next = new Set(checked);
    for (const item of items) {
      if (add) next.add(item.id);
      else next.delete(item.id);
    }
    onChange([...next]);
  }

  return (
    <>
      <Label className="sr-only" htmlFor="source-search">搜索站点或栏目</Label>
      <Input id="source-search" type="search" placeholder="搜索站点或栏目" value={term}
        onChange={e => setTerm(e.target.value)} autoComplete="off" />
      <div className="notice-tree">
        {!visible.length && <p className="notice-filter-hint" role="status">
          {query ? '没有匹配的站点或栏目' : '暂无可选来源'}
        </p>}
        {visible.map(({ site, matches }) => {
          const count = matches.filter(item => checked.has(item.id)).length;
          const open = Boolean(query) || expanded.has(site.id);
          const single = site.items.length === 1 && site.name === site.items[0].name;
          const parentId = `site-${site.id}`;
          return (
            <fieldset key={site.id}>
              <legend className="sr-only">{site.name}</legend>
              <div className="notice-tree-site">
                <Checkbox id={parentId} checked={count === matches.length ? true : count ? 'indeterminate' : false}
                  onCheckedChange={value => toggle(matches, value === true)} />
                <Label htmlFor={parentId}>{site.name}
                  {!single && <span>{query && matches.length !== site.items.length ? '匹配 ' : ''}{count ? `${count}/` : ''}{matches.length}</span>}
                </Label>
                {!single && !query && <Button type="button" size="icon" variant="ghost"
                  aria-label={`${open ? '收起' : '展开'}${site.name}`} aria-expanded={open} aria-controls={parentId + '-items'}
                  onClick={() => {
                    const next = new Set(expanded);
                    if (open) next.delete(site.id);
                    else next.add(site.id);
                    setExpanded(next);
                  }}>
                  {open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                </Button>}
              </div>
              {!single && <div id={parentId + '-items'} hidden={!open}>
                {open && matches.map(item =>
                  <div key={item.id} className="notice-tree-item">
                    <Checkbox id={`source-${item.id}`} checked={checked.has(item.id)}
                      onCheckedChange={value => toggle([item], value === true)} />
                    <Label htmlFor={`source-${item.id}`}>{columnName(item, site)}</Label>
                  </div>)}
              </div>}
            </fieldset>
          );
        })}
      </div>
    </>
  );
}

type FilterTab = 'sources' | 'date';
type FilterProps = {
  filters: Filters;
  sources: Source[];
  loading: boolean;
  onApply: (filters: Filters) => void;
};

export function NoticeFilters({ filters, sources, loading, onApply }: FilterProps) {
  const sites = useMemo(() => groupSources(sources), [sources]);
  const [tab, setTab] = useState<FilterTab | null>(null);
  const [draft, setDraft] = useState(filters);
  const [error, setError] = useState('');
  const trigger = useRef<HTMLButtonElement | null>(null);
  const endDate = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (error && tab === 'date') endDate.current?.focus();
  }, [error, tab]);
  const selected = selectedIds(draft, sites);
  const current = selectedIds(filters, sites);
  const single = sources.find(s => s.id === current[0]);
  const site = sites.find(group => group.id === filters.site);
  const summary = filters.sources.length === 0 ? site?.name || (filters.site ? '已选站点' : '全部来源')
    : current.length === 1 ? single?.name || '已选栏目' : `已选 ${current.length} 个栏目`;
  const range = rangeLabel(filters);
  const presetDays = range && matchingPreset(filters);
  const rangeSummary = presetDays ? (presetDays === 1 ? '今天' : `近 ${presetDays} 天`) : range;
  const customRange = range && !presetDays;
  function open(next: FilterTab, button: HTMLButtonElement) {
    trigger.current = button;
    setTab(next);
    setDraft(filters);
    setError('');
  }

  function apply() {
    if (draft.from && draft.to && draft.from > draft.to) {
      setTab('date');
      setError('结束日期不能早于开始日期');
      return;
    }
    setTab(null);
    onApply(draft);
  }

  return (
    <>
      <Button type="button" variant="outline" className="notice-filter-trigger" aria-haspopup="dialog"
        title={summary} onClick={e => open('sources', e.currentTarget)}>
        <ListFilter aria-hidden="true" /><span>{summary}</span><ChevronDown aria-hidden="true" />
      </Button>
      <Button type="button" variant="outline" className="notice-filter-trigger" aria-haspopup="dialog"
        title={range || '发布日期'} onClick={e => open('date', e.currentTarget)}>
        <CalendarDays aria-hidden="true" /><span>{customRange ? '自定义日期' : rangeSummary || '发布日期'}</span>
        <ChevronDown aria-hidden="true" />
      </Button>
      <Dialog open={tab !== null} onOpenChange={open => { if (!open) setTab(null); }}>
        <DialogContent className="notice-filter-dialog" data-feed-sensitive
          onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }}>
          <DialogHeader>
            <DialogTitle>筛选通知</DialogTitle>
            <DialogDescription className="sr-only">可跨站点选择多个栏目，按发布日期限定范围。</DialogDescription>
          </DialogHeader>
          <Tabs value={tab ?? 'sources'} onValueChange={v => setTab(v as FilterTab)}>
            <TabsList variant="line" aria-label="筛选条件">
              <TabsTrigger value="sources">站点和栏目{selected.length ? ` (${selected.length})` : ''}</TabsTrigger>
              <TabsTrigger value="date">发布日期{draft.from || draft.to ? ' · 已选' : ''}</TabsTrigger>
            </TabsList>
            <TabsContent value="sources" forceMount hidden={tab !== 'sources'} className="notice-filter-body">
              {loading ? <p role="status">正在加载来源…</p> :
                <SourceTree sites={sites} selected={selected} onChange={ids =>
                  setDraft({ ...draft, ...selection(ids, sites) })} />}
            </TabsContent>
            <TabsContent value="date" className="notice-filter-body">
              <div className="notice-presets">
                {[1, 7, 30].map(days => {
                  const preset = recentDays(days);
                  return <Button key={days} type="button" size="sm" variant="outline"
                    aria-pressed={draft.from === preset.from && draft.to === preset.to}
                    onClick={() => { setError(''); setDraft({ ...draft, ...preset }); }}>
                    {days === 1 ? '今天' : `近 ${days} 天`}
                  </Button>;
                })}
              </div>
              <div className="notice-date-range">
                {(['from', 'to'] as const).map(key =>
                  <div key={key}>
                    <Label htmlFor={'notice-' + key}>{key === 'from' ? '发布开始日期' : '发布结束日期'}</Label>
                    <Input id={'notice-' + key} type="date" name={key} value={draft[key]}
                      ref={key === 'to' ? endDate : undefined}
                      aria-invalid={Boolean(error)} aria-describedby={error ? 'notice-date-error' : undefined}
                      onChange={e => { setError(''); setDraft({ ...draft, [key]: e.target.value }); }} />
                  </div>)}
              </div>
              {error && <p id="notice-date-error" role="alert">{error}</p>}
              <p className="notice-filter-hint">开始和结束日期都包含当天，也可只填一项。</p>
            </TabsContent>
          </Tabs>
          <div className="notice-filter-actions">
            <Button type="button" variant="ghost" onClick={() => {
              setError('');
              setDraft(tab === 'date' ? { ...draft, from: '', to: '' } : { ...draft, site: '', sources: [] });
            }}>{tab === 'date' ? '清空日期' : '清空来源'}</Button>
            <Button type="button" onClick={apply}>应用筛选</Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function FilterTags({ filters, sources, onApply }: Omit<FilterProps, 'loading'>) {
  const range = rangeLabel(filters);
  const showDate = range && !matchingPreset(filters);
  if (filters.sources.length < 2 && !showDate) return null;
  const sites = groupSources(sources);
  const ids = filters.sources;
  const tags = ids.length < 2 ? [] : sites.flatMap(site => {
    const chosen = site.items.filter(s => ids.includes(s.id));
    if (chosen.length === site.items.length) return [{ name: site.name, items: chosen }];
    return chosen.map(item => ({ name: item.name, items: [item] }));
  });
  return (
    <div className="notice-tags">
      {tags.slice(0, 3).map(({ name, items }) => <Button type="button" variant="secondary" size="sm"
        key={items[0].id} aria-label={`移除${name}`}
        onClick={() => onApply({ ...filters, ...selection(ids.filter(id => !items.some(s => s.id === id)), sites) })}>
        <span>{name}</span><X aria-hidden="true" />
      </Button>)}
      {tags.length > 3 && <span>另有 {tags.length - 3} 项</span>}
      {showDate && <Button type="button" variant="secondary" size="sm" aria-label={`移除日期 ${range}`}
        onClick={() => onApply({ ...filters, from: '', to: '' })}>
        <span>{range}</span><X aria-hidden="true" />
      </Button>}
    </div>
  );
}
