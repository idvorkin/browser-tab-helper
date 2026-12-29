// R11: the sites where the comment tool never starts and from which nothing is sent or read. The worker and the host
// each check it. The list is optional, and without one no site is blocked. One that cannot be read or understood comes
// out as "not set up", which is off everywhere, since a typo must not open the sites it names.

const NAME = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/;

/** An IPv4 address written as IPv6 is that IPv4 address, and example.com. with its dot is example.com. */
function plainHost(hostname) {
  const mapped = hostname.match(/^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/);
  if (!mapped) return hostname.replace(/\.+$/, '');
  return mapped.slice(1).map((part) => parseInt(part, 16)).flatMap((n) => [n >> 8, n & 255]).join('.');
}

/** A site's name as the browser spells it in an address, or null. */
function siteName(entry) {
  if (typeof entry !== 'string') return null;
  const name = entry.trim().replace(/\.$/, '');
  const ipv6 = /^\[[0-9a-f:.]+\]$/i.test(name);
  if (!name || (!ipv6 && /[\s/\\:@?#%*]/.test(name)) || !URL.canParse(`http://${name}`)) return null;
  const { hostname } = new URL(`http://${name}`);
  return ipv6 || NAME.test(hostname) ? plainHost(hostname) : null;
}

/** { sites } from the file's text (null when there is no file), or { sites: null, problem }. Never quotes the file. */
export function parseBlockList(text) {
  const no = (problem) => ({ sites: null, problem });
  if (!text?.trim()) return { sites: [] };
  let entries;
  try {
    entries = JSON.parse(text);
  } catch {
    return no('the block list is not a JSON list');
  }
  if (!Array.isArray(entries)) return no('the block list is not a JSON list');
  const sites = entries.map(siteName);
  const bad = sites.indexOf(null);
  return bad < 0 ? { sites } : no(`entry ${bad + 1} of the block list is not a site's name, such as example.com`);
}

/** True for a listed site and its subdomains, for anything that is no web page, and always when `sites` is not known. */
export function isBlocked(url, sites) {
  if (!sites || typeof url !== 'string' || !URL.canParse(url)) return true;
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'http:' && protocol !== 'https:') return true;
  const host = plainHost(hostname);
  return sites.some((site) => host === site || host.endsWith(`.${site}`));
}
