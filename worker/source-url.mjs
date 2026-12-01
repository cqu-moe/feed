import {ValidationError} from './utils.mjs';

const trackingParameters=[/^utm_/i,/^fbclid$/i,/^gclid$/i,/^spm$/i];

export function parseHttpsUrl(value,field){
  if(typeof value!=='string'||value.length>2000)throw new ValidationError(`${field} must be an HTTPS URL`);
  let url;try{url=new URL(value);}catch{throw new ValidationError(`${field} must be an HTTPS URL`);}
  if(url.protocol!=='https:'||url.username||url.password||!url.hostname.includes('.'))throw new ValidationError(`${field} must be an HTTPS URL`);
  return url;
}

export function canonicalUrl(value){
  const url=parseHttpsUrl(value,'url');
  url.hash='';
  for(const key of [...url.searchParams.keys()]){
    if(trackingParameters.some(pattern=>pattern.test(key)))url.searchParams.delete(key);
  }
  return url;
}

// Youth's public-notice links also have an official VSB content endpoint.
// Keep article identity at the published URL; resolve only browser navigation.
export function articleNavigationUrl(value){
  const url=new URL(value);
  const article=/^\/info\/1009\/(\d+)\.htm$/.exec(url.pathname);
  if(url.origin==='https://youth.cqu.edu.cn'&&article&&!url.search){
    url.pathname='/content.jsp';
    url.search=new URLSearchParams({urltype:'news.NewsContentUrl',wbtreeid:'1009',wbnewsid:article[1]}).toString();
    url.hash='';
  }
  return url.href;
}
