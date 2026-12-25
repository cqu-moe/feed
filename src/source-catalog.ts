import type { Source } from './api';

const separator = ' · ';

export type SourceOrigin = { site: string; column: string };
export type CatalogSource = { source: Source; name: string; label: string };
export type CatalogSite = { id: string; name: string; items: CatalogSource[] };
export type SourceCatalog = {
  sites: CatalogSite[];
  getOrigin(sourceId: string, fallbackName: string): SourceOrigin;
  getFilterLabel(sourceId: string, fallback?: string): string;
};

function siteName(source: Source): string {
  if (source.siteName) return source.siteName;
  return URL.canParse(source.url) ? new URL(source.url).hostname : '未命名站点';
}

function columnName(source: Source, site: string): string {
  const prefix = site + separator;
  return source.name.startsWith(prefix) ? source.name.slice(prefix.length) : source.name;
}

export function createSourceCatalog(sources: Source[]): SourceCatalog {
  const groups = new Map<string, CatalogSite>();
  const columnSites = new Map<string, Set<string>>();
  const origins = new Map<string, SourceOrigin>();
  const filterLabels = new Map<string, string>();

  for (const source of sources) {
    const id = source.siteId || source.url;
    let site = groups.get(id);
    if (!site) {
      site = { id, name: siteName(source), items: [] };
      groups.set(id, site);
    }
    const name = columnName(source, site.name);
    site.items.push({ source, name, label: name });
    origins.set(source.id, { site: site.name, column: name === site.name ? '' : name });
    const ids = columnSites.get(name) ?? new Set<string>();
    ids.add(id);
    columnSites.set(name, ids);
  }

  const sites = [...groups.values()];
  for (const site of sites) {
    for (const item of site.items) {
      const duplicated = (columnSites.get(item.name)?.size ?? 0) > 1;
      if (duplicated && item.name !== site.name) item.label = site.name + separator + item.name;
      filterLabels.set(item.source.id, duplicated ? item.label : item.source.name);
    }
  }

  return {
    sites,
    getOrigin(sourceId: string, fallbackName: string): SourceOrigin {
      const origin = origins.get(sourceId);
      if (origin) return origin;
      const split = fallbackName.indexOf(separator);
      if (split < 0) return { site: fallbackName, column: '' };
      return {
        site: fallbackName.slice(0, split),
        column: fallbackName.slice(split + separator.length),
      };
    },
    getFilterLabel(sourceId: string, fallback = '已选栏目'): string {
      return filterLabels.get(sourceId) ?? fallback;
    },
  };
}
